// One selected launcher session owns both the native TUI and its web backend.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localCall } from './web/io.js';
import { setTimeout as delay } from 'node:timers/promises';
const base = dirname(fileURLToPath(import.meta.url));
const state = join(process.env.CODEX_HOME || '/home/dev/.codex', 'structure-web');
await mkdir(state, { recursive: true, mode: 0o700 });
const lock = await open(join(state, 'session.lock'), 'a', 0o600);
// flock locks the shared open-file description. The parent and engine keep the
// descriptor open; the kernel releases it even after an unclean process exit.
const acquired = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock.fd] });
if (acquired.status !== 0) {
  await lock.close();
  throw new Error('Codex is already open in another launcher session. Return to that session.');
}
let engine: ChildProcess | undefined, terminal: ChildProcess | undefined;
let stopping = false;
let done: Promise<void> | undefined;
const exited = (child: ChildProcess) => new Promise<void>(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) resolve();
  else child.once('exit', () => resolve());
});
async function stop(code = 0) {
  if (done) return done;
  stopping = true;
  done = (async () => {
    terminal?.kill('SIGTERM');
    engine?.kill('SIGTERM');
    await Promise.race([Promise.all([engine, terminal].filter(Boolean).map(child => exited(child!))), delay(5000, undefined, { ref: false })]);
    terminal?.kill('SIGKILL');
    if (engine?.pid) { try { process.kill(-engine.pid, 'SIGKILL'); } catch {} }
    await lock.close();
    process.exitCode = code;
  })();
  return done;
}
// Ctrl-C belongs to the foreground TUI, just as for the other harnesses.
process.on('SIGINT', () => {});
for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void stop());
try {
  const socket = process.env.STRUCTURE_CODEX_SOCKET || '/tmp/structure-codex-engine.sock';
  // Do not adopt or kill a backend from a previous always-on runtime.
  const existing = await localCall(socket, '/state').catch(() => null);
  if (existing) throw new Error('This container uses the previous Codex lifecycle. Finish its work, then stop and start the workspace to use the new lifecycle.');
  if (!stopping) {
    const log = await open(join(state, 'codex-engine.log'), 'a', 0o600);
    engine = spawn(process.execPath, [join(base, 'codex-engine.mjs')], {
      detached: true, stdio: ['ignore', log.fd, log.fd, lock.fd],
      env: { ...process.env, STRUCTURE_CODEX_OWNER_PID: String(process.pid) },
    });
    engine.once('error', error => { console.error(error.message); void stop(1); });
    engine.once('exit', () => { if (!stopping) { console.error('Codex backend stopped. Return to the launcher to start it again.'); void stop(1); } });
    await log.close();
    if (!stopping) terminal = spawn(process.execPath, [join(base, 'codex-attach.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, STRUCTURE_CODEX_OWNER_PID: String(process.pid) } });
    terminal?.once('error', error => { console.error(error.message); void stop(1); });
    terminal?.once('exit', code => { if (!stopping) void stop(code || 0); });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await stop(1);
}
