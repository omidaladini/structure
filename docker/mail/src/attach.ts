import { spawn } from 'node:child_process';
import { jsonFile } from './web/io.js';
import { sleep } from './common.js';
let cfg: any;
for (let i = 0; i < 300; i++) {
  cfg = await jsonFile('/tmp/structure-runtime.json');
  if (cfg) break;
  if (i === 0) console.log('Waiting for workspace setup…');
  await sleep(500);
}
if (!cfg) throw new Error('Workspace setup is still running. Inspect docker logs and try again.');
const child = spawn(process.execPath, ['/usr/local/lib/structure/launcher.mjs'], { stdio: 'inherit', env: { ...process.env, ...cfg.env } });
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
process.on('SIGHUP', () => child.kill('SIGHUP'));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code || 0; });
