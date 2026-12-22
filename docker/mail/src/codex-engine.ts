import { codexActivity, publish } from "./activity.js";
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, chmod, rm, open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { CodexRpc } from './web/rpc.js';
import { activeTurn, applyEvent, bounded as bound, MAX_TURNS, type Thread } from './web/state.js';
import { atomic, jsonFile, body, json } from './web/io.js';
import { TraceJournal } from './web/execution-trace.js';
import { RuntimeModelReader } from './web/runtime-model.js';
import { agentActivity } from './web/state.js';
import { Images, MAX_IMAGE_BYTES } from './web/images.js';
import { SendLedger } from './web/ledger.js';
import { configure, mailboxHookCommand } from './config.js';
import { context, rpc as mail, sleep } from './common.js';

const home = process.env.CODEX_HOME || '/home/dev/.codex';
const stateDir = join(home, 'structure-web');
const images = new Images(join(stateDir,'images'));
const bounded=(value:any)=>bound(images.project(value));
const sessionOwner = process.env.STRUCTURE_CODEX_OWNER_PID;
let ownerShutdown: (() => void) | undefined;
// Also guard initialization (including mailbox registration waits).
const ownerTimer = sessionOwner ? setInterval(() => {
  if (String(process.ppid) === sessionOwner) return;
  if (ownerShutdown) ownerShutdown();
  else { try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); } }
}, 500) : undefined;
await mkdir(stateDir, { recursive: true, mode: 0o700 });
const mainFile = join(stateDir, 'thread.json');
const socket = process.env.STRUCTURE_CODEX_SOCKET || '/tmp/structure-codex-engine.sock';
const endpoint = process.env.STRUCTURE_CODEX_ENDPOINT || 'ws://127.0.0.1:4545';
const app = process.env.STRUCTURE_MAIL_APP || 'Workspace';
const rpc = new CodexRpc();
const threads = new Map<string, Thread>();
const cursors = new Map<string, string | null>();
const requests = new Map<string, any>();
const watchedAgents = new Map<string, number>();
const subscribers = new Set<http.ServerResponse>();
const initialBacklogs=new WeakMap<http.ServerResponse,number>();
const ledger = new SendLedger(join(stateDir, 'sends'));
const activityFile = join(stateDir, 'activity.json');
const activityJournal = await (async()=>{
  try {
    const saved=await jsonFile(activityFile);
    // A web-only upgrade may have recorded spans while this older engine kept
    // running. Adopt that history on the first normal engine upgrade.
    const compatibility=saved?.version===2?null:await jsonFile(join(stateDir,'trace-compat.json')).catch(()=>null);
    return new TraceJournal(compatibility?.version===2?compatibility:saved);
  }catch(error){console.error('Activity history unavailable:',String(error));return new TraceJournal();}
})();
const modelReader=new RuntimeModelReader(process.env.CODEX_HOME || '/home/dev/.codex',activityJournal);
const backgrounds = new Map<string, any[]>();
const revisions = new Map<string, number>();
let activitySaving = Promise.resolve();
let mainId: string | null = (await jsonFile(mainFile))?.id || null;
let ready = false, stopping = false;
const subscribedMainThreads = new Set<string>();
let serial = Promise.resolve();
const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = serial.then(fn); serial = next.then(() => {}, () => {}); return next;
};
const admin = process.env.STRUCTURE_MAIL_ADMIN ? await context(process.env.STRUCTURE_MAIL_ADMIN) : null;
let activityQueue = Promise.resolve();
let mailContext: any, contextFile: string | undefined;
if (admin) {
  const directory = await mkdtemp(join(process.env.STRUCTURE_MAIL_DIR!, 'agent-'));
  const token = randomBytes(32).toString('hex');
  let registration: any;
  for (let attempt = 0; ; attempt++) {
    try {
      registration = await mail(admin, 'register', { agent: 'codex', harness: 'codex', token, target: { adapter: 'codex-app-server' } });
      break;
    } catch (error) {
      // An unclean container stop may leave its 30-second lease behind. Wait for
      // expiry; never take ownership away from a live, heartbeating harness.
      if (!String(error).includes('Mailbox already has a live owner') || attempt >= 35) throw error;
      if (!attempt) console.log('Waiting for the previous Codex mailbox lease to expire…');
      await sleep(1000);
    }
  }
  const { run } = registration;
  mailContext = { socket: admin.socket, token, agent: 'codex', harness: 'codex', run, directory, managedCodex: true };
  contextFile = join(directory, 'context.json');
  await atomic(contextFile, mailContext);
  if (mainId) await atomic(join(directory, 'main-thread.json'), { id: mainId });
}
// Structure's user explicitly authorizes unattended, full-permission harnesses
// inside Docker. Apply the same policy to browser-first and resumed sessions.
let argv = ['codex', 'app-server', '-c', 'approval_policy="never"',
  '-c', 'sandbox_mode="danger-full-access"', '--listen', endpoint];
if (contextFile) argv = (await configure('codex', argv, contextFile, process.env)).argv;
const log = await open(join(stateDir, 'engine.log'), 'a', 0o600);
const childEnv: NodeJS.ProcessEnv = { ...process.env, STRUCTURE_MAIL_CONTEXT: contextFile, STRUCTURE_CODEX_SERVICE: '1' };
delete childEnv.STRUCTURE_MAIL_ADMIN; delete childEnv.STRUCTURE_MAIL_MONITOR;
const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', log.fd, log.fd], env: childEnv });
child.on('error', error => { console.error(error.message); void shutdown(1); });
child.on('exit', () => { if (!stopping) void shutdown(1); });
rpc.on('disconnect', () => { if (!stopping && ready) void shutdown(1); });
function emit(type: string, data: unknown) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) {
    if (res.writableLength > (initialBacklogs.get(res)??1_000_000)) { res.destroy(); subscribers.delete(res); }
    else res.write(frame);
  }
}
function snapshot() {
  return { app, ready, mainId, capabilities:{images:true}, trace: activityJournal.snapshot(Date.now()), threads: [...threads.values()].filter(t => relevant(t.id)), cursors: Object.fromEntries(cursors), requests: [...requests.values()].filter(r => relevant(r.params.threadId)) };
}
function observeActivity(thread: Thread, sampled = false) {
  if (stopping) return;
  if (!relevant(thread.id)) return;
  activityJournal.reconcile(thread, Date.now(), [...requests.values()], backgrounds.get(thread.id) || [], sampled);
}
function saveActivity() {
  const data = JSON.parse(JSON.stringify(activityJournal.snapshot(Date.now(), true)));
  activitySaving = activitySaving.then(() => atomic(activityFile,data)).catch(error => console.error('Activity journal:',String(error)));
  return activitySaving;
}
async function bind(thread: Thread) {
  if (thread.parentThreadId || thread.ephemeral || thread.cwd !== process.cwd()) return;
  mainId = thread.id;
  await atomic(mainFile, { id: mainId });
  if (mailContext) await atomic(join(mailContext.directory, 'main-thread.json'), { id: mainId });
  if (activityJournal.runId && activityJournal.runId !== mainId) activityJournal.close(Date.now(),true);
  activityJournal.select(mainId);
  emit('main', { mainId });
  emit('traceSnapshot',activityJournal.snapshot(Date.now()));
}
function relevant(id: string): boolean {
  let candidate = threads.get(id); const seen = new Set<string>();
  while (candidate && !seen.has(candidate.id)) {
    if (candidate.id === mainId) return true;
    seen.add(candidate.id); candidate = threads.get(candidate.parentThreadId || '');
  }
  return false;
}
const cursorUpdates = new Set<string>();
async function refreshCursor(thread: Thread) {
  if (thread.turns.length < MAX_TURNS || cursorUpdates.has(thread.id)) return;
  cursorUpdates.add(thread.id);
  try {
    const page = await rpc.call('thread/turns/list', { threadId: thread.id, limit: MAX_TURNS, sortDirection: 'desc', itemsView: 'full' });
    // Only publish a cursor for the exact oldest cached turn. A newer turn may
    // have arrived while the authoritative history request was in flight.
    if (page.data.at(-1)?.id === thread.turns[0]?.id) {
      cursors.set(thread.id, page.nextCursor);
      emit('cursor', { id: thread.id, cursor: page.nextCursor });
    }
  } catch (error) { console.error('History cursor refresh:', String(error)); }
  finally { cursorUpdates.delete(thread.id); }
}
let stateTimer: NodeJS.Timeout | undefined;
function reportState() {
  if (!mailContext || stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = undefined;
    const waiting = [...requests.values()].some(r => r.params.threadId === mainId);
    const state = !mainId ? 'starting' : waiting ? 'waiting' : activeTurn(threads.get(mainId)) ? 'busy' : 'idle';
    void mail(mailContext, 'state', { state, target: { session: mainId, adapter: 'codex-app-server' } }).catch(() => {});
  }, 30);
}
rpc.on('event', (m: any) => {
  const p = images.project(m.params || {});
  if (m.id !== undefined) {
    const id = String(m.id);
    requests.set(id, { id, nativeId: m.id, method: m.method, params: bounded(p) });
    if (mailContext && mainId === p.threadId) void publish(mailContext, {kind:"waiting"});
    if (relevant(p.threadId)) emit('request', requests.get(id));
    const thread = threads.get(p.threadId); if (thread) observeActivity(thread);
    reportState(); return;
  }
  if (m.method === 'serverRequest/resolved') {
    const owner = threads.get(requests.get(String(p.requestId))?.params.threadId);
    requests.delete(String(p.requestId)); if (owner) observeActivity(owner); emit('resolved', { id: String(p.requestId) }); reportState(); return;
  }
  if (m.method === 'thread/started') {
    activityJournal.ingest(m.method,p,Date.now());
    const thread = { ...bounded(p.thread), turns: threads.get(p.thread.id)?.turns || [] } as Thread;
    threads.set(thread.id, thread);
    // A terminal-created conversation broadcasts thread/started, but its turn
    // events only reach subscribed clients. Select it immediately so the activity
    // sampler subscribes; waiting for turn/started leaves the web on the old chat.
    if (!thread.ephemeral && !thread.parentThreadId && thread.cwd === process.cwd()) {
      mainId = thread.id;
      void exclusive(() => bind(thread)).catch(error => { console.error(error); void shutdown(1); });
    }
    if (relevant(thread.id)) emit('thread', thread);
    observeActivity(thread);
    reportState(); return;
  }
  activityJournal.ingest(m.method,p,Date.now());
  const thread = threads.get(p.threadId);
  if (!thread) return;
  if (m.method === 'turn/started' && !thread.ephemeral && !thread.parentThreadId && thread.cwd === process.cwd() && mainId !== thread.id) {
    mainId = thread.id;
    void exclusive(() => bind(thread)).catch(error => { console.error(error); void shutdown(1); });
    emit('thread', thread);
  }
  revisions.set(thread.id,(revisions.get(thread.id) || 0)+1);
  if (mailContext && mainId === thread.id) {
    const event = codexActivity(m.method, p);
    if (event) activityQueue = activityQueue.then(() => publish(mailContext, event));
  }
  applyEvent(thread, m.method, p);
  if (p.item?.type === 'collabAgentToolCall' || p.item?.type === 'subAgentActivity') {
    const ids = p.item.receiverThreadIds || (p.item.agentThreadId ? [p.item.agentThreadId] : []);
    for (const id of ids.slice(0,16)) if (!threads.has(id)) void hydrate(id).catch(() => {});
  }
  observeActivity(thread);
  if (relevant(thread.id)) emit('native', { method: m.method, params: bounded(p) });
  if (['turn/started', 'turn/completed'].includes(m.method)) { reportState(); void refreshCursor(thread); }
});
// Hook trust is an app-server thread override, not a server -c setting.
// Carry Structure's unattended-hook policy into both creation and resume.
async function hydrate(id: string, resume = false) {
  const result = await rpc.call(resume ? 'thread/resume' : 'thread/read', resume ? { threadId: id, excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access', config: { bypass_hook_trust: true } } : { threadId: id });
  if (!threads.has(id)) threads.set(id, { ...bounded(result.thread), turns: [] });
  if (resume) subscribedMainThreads.add(id);
  const page = await rpc.call('thread/turns/list', { threadId: id, limit: 20, sortDirection: 'desc', itemsView: 'full' });
  const thread: Thread = { ...bounded(result.thread), turns: bounded(page.data).reverse() };
  for (const live of threads.get(id)?.turns || []) {
    const turn = thread.turns.find(t => t.id === live.id);
    if (!turn) { if (live.status === 'inProgress') thread.turns.push(live); continue; }
    for (const item of live.items) {
      const old = turn.items.find(i => i.id === item.id);
      if (!old) { if (live.status === 'inProgress') turn.items.push(item); continue; }
      for (const key of ['text', 'aggregatedOutput']) if (typeof item[key] === 'string' && item[key].startsWith(old[key] || '')) old[key] = item[key];
    }
  }
  const changed = JSON.stringify(threads.get(id)) !== JSON.stringify(thread);
  const cursorChanged = cursors.get(id) !== page.nextCursor;
  threads.set(id, thread); cursors.set(id, page.nextCursor);
  observeActivity(thread, true);
  if (changed) emit('thread', thread);
  if (cursorChanged) emit('cursor', { id, cursor: page.nextCursor });
  return thread;
}
let discovering = false;
async function discoverAgents() {
  if (discovering || !mainId) return;
  discovering = true;
  const ancestor = mainId;
  try {
    let cursor: string | undefined;
    do {
      const page = await rpc.call('thread/list', { ancestorThreadId: ancestor, cursor, limit: 100,
        sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'] });
      if (mainId !== ancestor) return;
      for (const raw of page.data || []) {
        const old = threads.get(raw.id);
        const thread = { ...bounded(raw), turns: old?.turns || [] } as Thread;
        threads.set(thread.id, thread);
        // Child events need not reach every client. Poll without resuming agents.
        if (JSON.stringify(old) !== JSON.stringify(thread)) emit('thread', thread);
        observeActivity(thread,true);
      }
      cursor = page.nextCursor || undefined;
    } while (cursor);
    for (const [id, until] of watchedAgents) {
      if (until < Date.now() || !relevant(id)) { watchedAgents.delete(id); continue; }
      await hydrate(id).catch(error => console.error('Agent activity refresh:', String(error)));
    }
  } catch (error) { console.error('Agent discovery:', String(error)); }
  finally { discovering = false; }
}
async function main() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await rpc.connect(endpoint); break; }
    catch { if (child.exitCode !== null || attempt === 99) throw new Error('Codex did not start; inspect engine.log'); await sleep(100); }
  }
  // Remote TUI new-thread requests use the client home's defaults, not only
  // app-server argv. This is the app-specific Docker home, never host Codex.
  const { config } = await rpc.call('config/read', { includeLayers: false, cwd: process.cwd() });
  await rpc.call('config/batchWrite', { edits: [
    // Seed a default for older app homes too; preserve explicit model choices.
    ...(!config.model ? [{ keyPath: 'model', value: 'gpt-6-astra', mergeStrategy: 'replace' }] : []),
    { keyPath: 'approval_policy', value: 'never', mergeStrategy: 'replace' },
    { keyPath: 'sandbox_mode', value: 'danger-full-access', mergeStrategy: 'replace' },
  ], reloadUserConfig: true });
  if (contextFile) {
    // Trust exactly the hooks Structure just generated. A remote TUI otherwise
    // presents a startup review even when per-thread execution bypass is set.
    const listed = await rpc.call('hooks/list', { cwds: [process.cwd()] });
    const owned = listed.data.flatMap((entry: any) => entry.hooks).filter((hook: any) =>
      hook.source === 'sessionFlags' && hook.handlerType === 'command' && hook.command === mailboxHookCommand(contextFile!));
    if (!owned.some((h: any) => h.eventName === 'sessionStart') || !owned.some((h: any) => h.eventName === 'postToolUse'))
      throw new Error('Structure mailbox hooks are missing from the native server');
    const edits = owned.filter((h: any) => h.trustStatus !== 'trusted').map((h: any) => ({
      keyPath: `hooks.state.${JSON.stringify(h.key)}.trusted_hash`, value: h.currentHash, mergeStrategy: 'replace',
    }));
    if (edits.length) await rpc.call('config/batchWrite', { edits, reloadUserConfig: true });
  }
  if (mainId) {
    activityJournal.select(mainId);
    try {
      await hydrate(mainId, true);
      await discoverAgents();
    } catch (error) {
      if (String(error).includes('no rollout found')) { mainId = null; await atomic(mainFile, { id: null }); }
      else throw error;
    }
  }
  ready = true; reportState();
  await rm(socket, { force: true });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  await chmod(socket, 0o600);
  await atomic('/tmp/structure-codex-ready.json', { endpoint, socket });
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url!, 'http://local');
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      const frame=`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`;
      initialBacklogs.set(res,Buffer.byteLength(frame)+1_000_000);
      if(res.write(frame))initialBacklogs.delete(res);else res.once('drain',()=>initialBacklogs.delete(res));
      subscribers.add(res); res.on('close', () => subscribers.delete(res)); return;
    }
    if (req.method === 'GET' && url.pathname === '/state') { json(res, 200, snapshot()); return; }
    if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
      const image=await images.read(url.pathname.slice('/images/'.length));res.writeHead(200,{'content-type':image.type,'cache-control':'no-store','x-content-type-options':'nosniff'}).end(image.bytes);return;
    }
    if (req.method !== 'POST') { json(res, 404, { error: 'Not found' }); return; }
    const input = await body(req,url.pathname==='/images'?Math.ceil(MAX_IMAGE_BYTES/3)*4+1024:65536);
    if(url.pathname==='/images'){const saved=await images.upload(input.data);json(res,200,{id:saved.id});return;}
    if(url.pathname==='/history'){
      if(!ready||!relevant(input.threadId))throw new Error('Unknown conversation');
      const limit=input.limit??5;
      if(!Number.isInteger(limit)||limit<1||limit>20)throw new Error('Invalid history page size');
      const page=await rpc.call('thread/turns/list',{threadId:input.threadId,cursor:input.cursor,limit,sortDirection:'desc',itemsView:'full'});
      json(res,200,images.project(page));return;
    }
    const result = await exclusive(async () => {
      if (!ready) throw new Error('Codex is reconnecting');
      if (url.pathname === '/prepare-attach') {
        const id = input.threadId || mainId;
        if (id) {
          const { thread } = await rpc.call('thread/read', { threadId: id });
          if (thread.cwd !== process.cwd() || thread.parentThreadId) throw new Error('Not a main conversation in this workspace');
          const selected = await hydrate(id, true);
          await bind(selected);
          await rpc.call('thread/settings/update', { threadId: id, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
        }
        return { ready: true };
      }
      if (url.pathname === '/send') {
        if (typeof input.text !== 'string' || (!input.text.trim() && !input.images?.length) || input.text.length > 32_000) throw new Error('Write a message of up to 32,000 characters');
        return ledger.run(input.id, { text: input.text, threadId: input.threadId, expectedTurnId: input.expectedTurnId || null, ...(input.images?.length?{images:input.images}:{}) }, async () => {
          const attached=await images.inputs(input.images);
          if (input.threadId !== mainId) throw new Error('The terminal changed conversations. Review the current chat before sending.');
          if (!mainId) {
            const result = await rpc.call('thread/start', { cwd: process.cwd(), approvalPolicy: 'never', sandbox: 'danger-full-access', config: { bypass_hook_trust: true } });
            const thread = { ...result.thread, turns: [] }; threads.set(thread.id, thread); await bind(thread);
          }
          const turn = activeTurn(threads.get(mainId!));
          if ((input.expectedTurnId || null) !== (turn?.id || null)) throw new Error('Codex changed state. Review the latest messages and send again.');
          const args = { threadId: mainId, clientUserMessageId: input.id, input: [...(input.text.trim()?[{ type: 'text', text: input.text, text_elements: [] }]:[]),...attached] };
          return turn ? rpc.call('turn/steer', { ...args, expectedTurnId: turn.id }) : rpc.call('turn/start', { ...args, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
        });
      }
      if (url.pathname === '/interrupt') {
        if (input.threadId !== mainId || input.turnId !== activeTurn(threads.get(mainId!))?.id) throw new Error('This turn is no longer active');
        return rpc.call('turn/interrupt', { threadId: mainId, turnId: input.turnId });
      }
      if (url.pathname === '/answer') {
        const pending = requests.get(input.id);
        if (!pending || pending.params.threadId !== mainId) throw new Error('This question is no longer pending in the main conversation');
        if (pending.method !== 'item/tool/requestUserInput') throw new Error('This request needs the native Codex terminal');
        const answers: any = {};
        for (const q of pending.params.questions || []) {
          const values = input.answers?.[q.id];
          if (!Array.isArray(values) || !values.length || values.some((v: any) => typeof v !== 'string' || v.length > 8000)) throw new Error('Answer each question');
          answers[q.id] = { answers: values };
        }
        rpc.respond(pending.nativeId, { answers });
        requests.delete(input.id); emit('resolved', { id: input.id }); reportState();
        return { submitted: true };
      }
      if (url.pathname === '/agent') {
        if (!relevant(input.threadId) || input.threadId === mainId) throw new Error('Unknown agent');
        watchedAgents.set(input.threadId, Date.now() + 30_000);
        return await hydrate(input.threadId);
      }
      throw new Error('Unknown operation');
    });
    json(res, 200, result);
  } catch (error) { json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
});
const modelTimer=setInterval(()=>{if(ready)modelReader.poll();},1000);
const heartbeat = setInterval(() => { for (const res of subscribers) res.write(': heartbeat\n\n'); }, 15_000);
const agentTimer = setInterval(() => { if (ready && mainId) void discoverAgents(); }, 3000);
let sampling = false;
const activityTimer = setInterval(async () => {
  if (!ready || sampling) return;
  sampling = true;
  try {
    const candidates = [...threads.values()].filter(t => relevant(t.id) &&
      (t.id === mainId || t.status?.type === 'active' || activeTurn(t) || backgrounds.get(t.id)?.length));
    // Bounded concurrency; monitoring never resumes an agent or sends a prompt.
    for (let offset=0; offset<candidates.length; offset+=4) await Promise.all(candidates.slice(offset,offset+4).map(async thread => {
      const revision = revisions.get(thread.id) || 0;
      try {
        // A TUI-created main thread broadcasts status but needs a subscription
        // before this client receives its turns, tokens and approval requests.
        if (thread.id === mainId && !subscribedMainThreads.has(thread.id)) await hydrate(thread.id, true);
        if (thread.parentThreadId) {
          const page = await rpc.call('thread/turns/list',{threadId:thread.id,limit:3,sortDirection:'desc',itemsView:'full'},3000);
          if ((revisions.get(thread.id) || 0) !== revision) return;
          for (const last of [...page.data].reverse()) {
            const index = thread.turns.findIndex(t=>t.id===last.id);
            if (index>=0) thread.turns[index]=bounded(last); else thread.turns.push(bounded(last));
            thread.turns=thread.turns.slice(-MAX_TURNS);
            if (last === page.data[0]) thread.status={type:last.status==='inProgress'?'active':last.status==='failed'?'systemError':'idle'};
          }
        }
        try { const result = await rpc.call('thread/backgroundTerminals/list',{threadId:thread.id,limit:20},2000); backgrounds.set(thread.id,result.data || []); } catch { backgrounds.delete(thread.id); }
        if ((revisions.get(thread.id) || 0) === revision) observeActivity(thread,true);
      } catch {
        if(stopping || !relevant(thread.id))return;
        activityJournal.unavailable(thread.id,Date.now());
      }
    }));
  } finally { sampling=false; }
},1000);
const traceTimer=setInterval(()=>{const delta=activityJournal.drain(Date.now());if(delta)emit('trace',delta);},150);
const activitySaveTimer=setInterval(()=>{if(ready)void saveActivity();},5000);
let polling = false;
const mailboxTimer = setInterval(async () => {
  if (polling || !mailContext) return;
  polling = true;
  try {
    try { await mail(mailContext, 'heartbeat', { delivery_error: null }); }
    catch (error) {
      if (!String(error).includes('Mailbox session expired')) throw error;
      // Reconnect only this token's current owner; the mailbox service rejects
      // superseded registrations, so an old engine cannot steal a newer run.
      await mail(mailContext, 'register_agent');
      reportState();
    }
    if (!ready || !mainId) return;
    if (activeTurn(threads.get(mainId)) || requests.size) return;
    const wake = await mail(mailContext, 'wake');
    if (!wake) return;
    try {
      await exclusive(async () => {
        if (activeTurn(threads.get(mainId!)) || requests.size) throw new Error('Codex became busy; wake deferred');
        await rpc.call('turn/start', { threadId: mainId, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, input: [{ type: 'text', text: wake.text, text_elements: [] }] });
      });
      await mail(mailContext, 'wake_result', { generation: wake.generation });
    } catch(error) { await mail(mailContext, 'wake_result', { generation: wake.generation, error: String(error) }); }
  } catch {} finally { polling = false; }
}, 1000);
ownerShutdown = () => { void shutdown(); };
async function shutdown(code = 0) {
  if (stopping) return; stopping = true; ready = false;
  clearInterval(ownerTimer); clearInterval(traceTimer);clearInterval(modelTimer);modelReader.close();
  clearInterval(heartbeat); clearInterval(mailboxTimer); clearInterval(agentTimer); clearInterval(activityTimer); clearInterval(activitySaveTimer); clearTimeout(stateTimer);
  activityJournal.close(Date.now()); await saveActivity();
  for (const res of subscribers) res.end();
  server.close(); rpc.close(); child.kill('SIGTERM');
  await images.flush();
  await Promise.race([new Promise(r => child.once('exit', r)), sleep(2500)]);
  child.kill('SIGKILL');
  if (mailContext) await mail(mailContext, 'unregister_agent').catch(() => {});
  await rm('/tmp/structure-codex-ready.json', { force: true });
  await log.close();
  await rm(socket, { force: true });
  // This engine was spawned as its own process group by codex-session. Reap
  // commands as well, including when its session owner was killed abruptly.
  if (sessionOwner) { try { process.kill(-process.pid, 'SIGKILL'); } catch {} }
  process.exit(code);
}
for (const signal of ['SIGTERM','SIGINT','SIGHUP'] as const) process.on(signal, () => void shutdown());
process.on('uncaughtException', error => { console.error(error); void shutdown(1); });
main().catch(error => { console.error(error); void shutdown(1); });
