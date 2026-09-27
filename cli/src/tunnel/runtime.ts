import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startRouter } from './router.js';
import type { TunnelState } from './cloudflare.js';

export function connectorConfig(state:TunnelState, port:number, credentials:string) {
  return {
    tunnel:state.tunnelId, 'credentials-file':credentials,
    ingress:[{
      hostname:`*.${state.domain}`, service:`http://127.0.0.1:${port}`,
      originRequest:{access:{required:true, teamName:state.teamName, audTag:[state.audience]}},
    }, {service:'http_status:404'}],
  };
}

export async function runForeground(binary:string, directory:string, state:TunnelState, appsDir:string, signal:AbortSignal): Promise<number> {
  signal.throwIfAborted();
  const router = await startRouter(appsDir, state.domain);
  let runtime:string | undefined;
  try {
    runtime = await mkdtemp(join(directory, 'runtime-'));
    const credentials = join(runtime, 'credentials.json');
    const config = join(runtime, 'config.json');
    await writeFile(credentials, JSON.stringify({AccountTag:state.accountId, TunnelID:state.tunnelId, TunnelSecret:state.tunnelSecret}), {mode:0o600});
    // JSON is a YAML subset accepted by cloudflared's configuration reader.
    await writeFile(config, JSON.stringify(connectorConfig(state, router.port, credentials)), {mode:0o600});
    signal.throwIfAborted();
    const env:NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SYSTEMROOT']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    console.log(`Serving configured apps at https://<app>.${state.domain}/`);
    console.log('Google login required. Ctrl-C closes the tunnel; app containers keep running.');
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(binary, ['tunnel', '--no-autoupdate', '--config', config, '--metrics', '127.0.0.1:0', 'run', state.tunnelId!], {
        stdio:['ignore', 'inherit', 'inherit'], env,
      });
      let timer:ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        child.kill('SIGTERM');
        void router.close();
        timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        timer.unref();
      };
      const cleanup = () => { signal.removeEventListener('abort', stop); if (timer) clearTimeout(timer); };
      signal.addEventListener('abort', stop, {once:true});
      child.once('error', error => { cleanup(); reject(new Error(`Could not start cloudflared: ${error.message}`)); });
      child.once('close', (code, childSignal) => {
        cleanup();
        if (signal.aborted) resolve(130);
        else if (code === 0) resolve(0);
        else reject(new Error(`cloudflared stopped (${childSignal ?? `exit ${code}`}).`));
      });
      if (signal.aborted) stop();
    });
  } finally {
    await router.close();
    if (runtime) await rm(runtime, {recursive:true, force:true});
  }
}
