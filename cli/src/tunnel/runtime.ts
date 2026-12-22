import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startRouter } from './router.js';
import type { TunnelState } from './cloudflare.js';
import { readMcpConfig, validateTunnel, type McpConfig } from '../mcp/config.js';
import { mcpHandler, accessVerifier } from '../mcp/server.js';
import { readMode } from '../mcp/access.js';
import { WorkspaceSource } from '../mcp/source.js';

export function connectorConfig(state:TunnelState, port:number, credentials:string, mcp:McpConfig|null=null) {
  validateTunnel(mcp,state);
  const route=(hostname:string,audience:string)=>({hostname,service:`http://127.0.0.1:${port}`,
    originRequest:{access:{required:true,teamName:state.teamName,audTag:[audience]}}});
  return {
    tunnel:state.tunnelId, 'credentials-file':credentials,
    ingress:[...Object.values(mcp?.projects??{}).filter(p=>p.enabled).sort((a,b)=>a.hostname.localeCompare(b.hostname)).map(p=>route(p.hostname,p.audience)),
      route(`*.${state.domain}`,state.audience!),{service:'http_status:404'}],
  };
}

export async function runForeground(binary:string, directory:string, state:TunnelState, appsDir:string, signal:AbortSignal, refresh?:()=>Promise<void>): Promise<number> {
  signal.throwIfAborted();
  const load=async()=>{const c=await readMcpConfig(join(directory,'mcp.json'));validateTunnel(c,state);return c;};
  let current=await load();
  const source=new WorkspaceSource(appsDir);
  const handler=mcpHandler({domain:state.domain,config:load,
    mode:project=>readMode(directory,project),
    mail:(name,op,args)=>source.mail(name,op,args),
    verify:accessVerifier(state.teamName),read:(name,op,args)=>source.read(name,op,args)});
  const router = await startRouter(appsDir, state.domain, handler);
  let runtime:string | undefined;
  try {
    runtime = await mkdtemp(join(directory, 'runtime-'));
    const credentials = join(runtime, 'credentials.json');
    const config = join(runtime, 'config.json');
    await writeFile(credentials, JSON.stringify({AccountTag:state.accountId, TunnelID:state.tunnelId, TunnelSecret:state.tunnelSecret}), {mode:0o600});
    const env:NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SYSTEMROOT']) if (process.env[key]) env[key] = process.env[key];
    console.log(`Serving configured apps at https://<app>.${state.domain}/`);
    console.log('Google login required. Ctrl-C closes the tunnel; app containers keep running.');
    while(!signal.aborted) {
      const serialized=JSON.stringify(connectorConfig(state,router.port,credentials,current));
      // JSON is a YAML subset accepted by cloudflared.
      await writeFile(config,serialized,{mode:0o600});
      if(signal.aborted)return 130;
      const result=await new Promise<'reload'|number>((resolve,reject)=>{
        const child=spawn(binary,['tunnel','--no-autoupdate','--config',config,'--metrics','127.0.0.1:0','run',state.tunnelId!],{stdio:['ignore','inherit','inherit'],env});
        let killTimer:ReturnType<typeof setTimeout>|undefined;
        let pending:Promise<void>|undefined;
        let reloading=false,closed=false;
        const stop=()=>{child.kill('SIGTERM');if(!killTimer){killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);killTimer.unref();}};
        const poll=setInterval(()=>{
          if(pending||closed||reloading||signal.aborted)return;
          pending=(async()=>{
            try {
              if(refresh)await refresh();
              const next=await load();
              if(!closed&&!signal.aborted&&JSON.stringify(connectorConfig(state,router.port,credentials,next))!==serialized){current=next;reloading=true;stop();}
            }catch(error){if(!signal.aborted)console.error(`MCP discovery: ${error instanceof Error?error.message:'unavailable'}`);}
          })().finally(()=>{pending=undefined;});
        },5000);
        const cleanup=async()=>{closed=true;clearInterval(poll);signal.removeEventListener('abort',stop);if(killTimer)clearTimeout(killTimer);if(pending)await pending;};
        signal.addEventListener('abort',stop,{once:true});
        child.once('error',error=>{void cleanup().then(()=>reject(new Error(`Could not start cloudflared: ${error.message}`)));});
        child.once('close',(code,childSignal)=>{void cleanup().then(()=>{
          if(signal.aborted)resolve(130);
          else if(reloading)resolve('reload');
          else if(code===0)resolve(0);
          else reject(new Error(`cloudflared stopped (${childSignal??`exit ${code}`}).`));
        });});
        if(signal.aborted)stop();
      });
      if(result!=='reload')return result;
      console.log('Updating tunnel routes for discovered MCP projects…');
    }
    return 130;
  } finally {
    await router.close();
    if (runtime) await rm(runtime, {recursive:true, force:true});
  }
}
