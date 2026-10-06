import { activeTurn, agentActivity, type Thread } from './state.js';

// Renderer-independent observations, in server wall-clock milliseconds. We never
// infer historical item start times from a completed transcript.
export type ActivityKind = 'model' | 'tool' | 'agent' | 'input' | 'idle' | 'error' | 'unknown';
export type ActivityState = { kind: ActivityKind; label: string; details: string[] };
export type ActivitySpan = ActivityState & { id: string; start: number; end: number | null; sampled: boolean };
export type ActivityRow = { id: string; parentId: string | null; name: string; task: string; spans: ActivitySpan[]; observedAt: number };
export type ActivitySnapshot = { version: 1; at: number; rows: ActivityRow[] };
const short = (value: unknown, size = 350) => String(value || '').slice(0, size);
export function describeActivity(thread: Thread, all: Map<string, Thread>, requests: any[] = [], background: any[] = []): ActivityState {
  const pending = requests.filter(r => r.params?.threadId === thread.id);
  const flags = thread.status?.activeFlags || [];
  const bg = background.slice(0, 4).map(p => 'Background: ' + short(p.command));
  if (pending.length || flags.length) return { kind: 'input', label: flags.includes('waitingOnApproval') ? 'Waiting for approval' : 'Waiting for input', details: [...pending.flatMap(r => (r.params?.questions || []).map((q: any) => short(q.question))), ...bg].slice(0, 8) };
  if (thread.status?.type === 'systemError') return { kind: 'error', label: 'Agent error', details: bg };
  const turn = activeTurn(thread);
  if (!turn && thread.status?.type !== 'active') {
    const status = agentActivity(thread, all).status;
    return { kind: status === 'Error' ? 'error' : 'idle', label: status === 'Idle' ? 'Idle' : status, details: bg };
  }
  if (thread.status?.type === 'notLoaded') return {kind:'unknown',label:'Activity unavailable',details:bg};
  const running = (turn?.items || []).filter(i => i.status === 'inProgress');
  const waits = running.filter(i => i.type === 'collabAgentToolCall' && i.tool === 'wait');
  const tools = running.filter(i => ['commandExecution','mcpToolCall','dynamicToolCall','fileChange','webSearch','imageGeneration','sleep'].includes(i.type));
  const details = tools.map(i => i.type === 'commandExecution' ? short(i.command) : i.type === 'mcpToolCall' ? `${short(i.server)} / ${short(i.tool)}` : i.type === 'fileChange' ? 'Editing ' + (i.changes || []).map((c: any) => short(c.path,120)).join(', ') : short(i.tool || i.type));
  for (const wait of waits) {
    const names = (wait.receiverThreadIds || []).map((id: string) => all.get(id)?.agentNickname || all.get(id)?.name || id.slice(-6));
    details.push('Waiting for ' + (names.join(', ') || 'sub-agents'));
  }
  const foregroundIds = new Set(tools.map(i=>i.id));
  const extraBackground = background.filter(p=>!foregroundIds.has(p.itemId)).slice(0,4).map(p=>'Background: '+short(p.command));
  if (tools.length) return {kind:'tool',label:tools.length > 1 ? `${tools.length} tools running` : tools[0].type === 'commandExecution' ? 'Running command' : 'Waiting for tool',details:[...details,...extraBackground].slice(0,8)};
  if (waits.length) return {kind:'agent',label:'Waiting for agents',details:[...details,...bg].slice(0,8)};
  // Native child history can mark a yielded call completed and use different
  // item IDs from the process inventory. The live inventory is authoritative
  // evidence that work continues; do not mislabel that interval as model-only.
  if(background.length) return {kind:'tool',label:background.length>1?'Background commands':'Background command',details:bg};
  return {kind:'model',label:'Model working',details:['Waiting for or receiving the model response',...bg]};
}

export class ActivityJournal {
  rows = new Map<string, ActivityRow>();
  private sequence = 0;
  constructor(saved?: ActivitySnapshot) {
    if (saved?.version !== 1 || !Array.isArray(saved.rows)) return;
    for (const row of saved.rows) {
      for(const span of row.spans)this.sequence=Math.max(this.sequence,Number(span.id.split(':').at(-1))||0);
      // Last saved observation is the only defensible endpoint after a crash.
      const spans = row.spans.map(s => ({...s,end:s.end ?? Math.max(s.start,row.observedAt)}));
      this.rows.set(row.id,{...row,spans});
    }
  }
  observe(thread: Thread, state: ActivityState, at: number, sampled = false, task = ''): ActivityRow | undefined {
    task=short(task,180);
    state={...state,label:short(state.label,120),details:state.details.map(d=>short(d)).slice(0,8)};
    let row = this.rows.get(thread.id);
    const name = thread.parentThreadId ? short(thread.agentNickname || thread.name || 'Agent ' + thread.id.slice(-6),80) : 'Codex';
    const metadataChanged = !row || row.name !== name || row.task !== task;
    if (!row) { row = {id:thread.id,parentId:thread.parentThreadId || null,name,task,spans:[],observedAt:at}; this.rows.set(thread.id,row); }
    at = Math.max(at,row.observedAt); // A wall-clock correction must not reverse intervals.
    row.name = name; row.task = short(task,180); row.observedAt = at;
    const last = row.spans.at(-1);
    if (last && last.end === null && JSON.stringify([last.kind,last.label,last.details]) === JSON.stringify([state.kind,state.label,state.details])) return metadataChanged ? row : undefined;
    if (last?.end === null) last.end = at;
    row.spans.push({...state,details:state.details.map(d=>short(d)).slice(0,8),id:`${thread.id}:${at}:${++this.sequence}`,start:at,end:null,sampled});
    this.prune(at);
    return row;
  }
  touch(at: number) { for (const row of this.rows.values()) if (row.spans.at(-1)?.end === null) row.observedAt = Math.max(at,row.observedAt); }
  close(at: number) { for (const row of this.rows.values()) { const last=row.spans.at(-1); if (last?.end===null) last.end=Math.max(last.start,at); row.observedAt=Math.max(at,row.observedAt); } }
  prune(at: number) {
    for (const [id,row] of this.rows) {
      row.spans = row.spans.filter(s => (s.end ?? at) >= at - 86400_000).slice(-300);
      if (!row.spans.length) this.rows.delete(id);
    }
    const all = [...this.rows.values()].flatMap(r=>r.spans.map(s=>({r,s}))).sort((a,b)=>a.s.start-b.s.start);
    for (const {r,s} of all.slice(0,Math.max(0,all.length-2000))) if (s.end !== null) r.spans=r.spans.filter(v=>v!==s);
    for (const [id,row] of this.rows) if (!row.spans.length) this.rows.delete(id);
  }
  snapshot(at: number, filter = (_id: string) => true): ActivitySnapshot { this.prune(at); return {version:1,at,rows:[...this.rows.values()].filter(r=>filter(r.id))}; }
}
