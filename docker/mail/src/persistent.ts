import { spawn, type ChildProcess } from 'node:child_process';
import { open, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomic } from './web/io.js';
const base = dirname(fileURLToPath(import.meta.url));
const dir = join(process.env.CODEX_HOME || '/home/dev/.codex', 'structure-web');
await mkdir(dir, { recursive: true, mode: 0o700 });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('STRUCTURE_MAIL_')));
await atomic('/tmp/structure-runtime.json', { env: { ...env, STRUCTURE_PERSISTENT: '1' } });
let stopping = false;
const children = new Set<ChildProcess>();
const timers = new Set<NodeJS.Timeout>();
async function supervise(name: string) {
  const log = await open(join(dir, name + '.log'), 'a', 0o600);
  let failures = 0;
  const launch = () => {
    if (stopping) return;
    const started = Date.now();
    const child = spawn(process.execPath, [join(base, name + '.mjs')], { stdio: ['ignore', log.fd, log.fd], detached: true });
    children.add(child);
    const exited = () => {
      children.delete(child);
      // Reap the entire owned generation, including an orphaned app-server,
      // before starting another. Never adopt or kill unrelated Codex processes.
      try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
      if (!stopping) {
        failures = Date.now() - started > 60_000 ? 0 : failures + 1;
        const timer = setTimeout(() => { timers.delete(timer); launch(); }, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)));
        timers.add(timer);
      }
    };
    child.once('exit', exited);
    child.once('error', error => console.error(`${name}: ${error.message}`));
  };
  launch();
}
await supervise('codex-engine');
await supervise('web-server');
console.log('Workspace services ready. Terminal exit detaches; use structure stop to stop the workspace.');
async function stop() {
  if (stopping) return; stopping = true;
  await rm('/tmp/structure-runtime.json', { force: true });
  for (const timer of timers) clearTimeout(timer);
  for (const child of children) { try { process.kill(-child.pid!, 'SIGTERM'); } catch {} }
  setTimeout(() => {
    for (const child of children) { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} }
    process.exit(0);
  }, 4000);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
