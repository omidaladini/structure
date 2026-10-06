import { spawn } from 'node:child_process';
import { localCall } from './web/io.js';
import { sleep } from './common.js';
const endpoint = process.env.STRUCTURE_CODEX_ENDPOINT || 'ws://127.0.0.1:4545';
const socket = process.env.STRUCTURE_CODEX_SOCKET || '/tmp/structure-codex-engine.sock';
let state: any;
for (let i = 0; i < 120; i++) {
  try { state = await localCall(socket, '/state'); if (state.ready) break; } catch {}
  if (!i) console.log('Connecting to Codex…');
  await sleep(500);
}
if (!state?.ready) throw new Error('Codex could not start. See ~/.codex/structure-web/engine.log');
// Remote attachment rejects the ordinary full-access flag, but the TUI sends
// its own policy when starting/resuming turns. Set both client config values
// in the app-specific home (by the engine), and repair the selected saved
// session through the server before attaching; remote resume rejects CLI overrides.
const original = process.argv.slice(2).filter(arg => arg !== '--dangerously-bypass-approvals-and-sandbox');
if (original[0] === 'codex') original.shift();
// Explicit native resume/fork selections remain native. The ordinary tab opens
// the one conversation selected by Structure, or starts its first empty thread.
const explicit = original.some(a => ['resume', 'fork'].includes(a));
const hasHistory = state.threads.find((t: any) => t.id === state.mainId)?.turns?.length;
const selectedId = explicit ? original.find(arg => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(arg)) : hasHistory ? state.mainId : null;
if (selectedId) {
  await localCall(socket, '/prepare-attach', { threadId: selectedId });
  state = await localCall(socket, '/state');
}
const current = state.threads.find((t: any) => t.id === state.mainId);
const args = !explicit && current?.turns?.length
  ? ['resume', '--remote', endpoint, state.mainId, ...original]
  : ['--remote', endpoint, ...original];
const child = spawn('codex', args, { stdio: 'inherit' });
process.on('SIGINT', () => {});
for (const signal of ['SIGTERM','SIGHUP'] as const) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code || 0; });
