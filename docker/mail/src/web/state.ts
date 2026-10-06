// The view is a bounded cache of native Codex data, never a second transcript.
export type Item = { id: string; type: string; [key: string]: any };
export type Turn = { id: string; status: string; items: Item[]; plan?: {step: string; status: string}[]; error?: any };
export type Thread = { id: string; parentThreadId?: string | null; name?: string | null; agentNickname?: string | null; model?: string; status?: any; turns: Turn[]; [key: string]: any };
export const MAX_TURNS = 30;
export function bounded(value: any, depth = 0): any {
  if (typeof value === 'string') return value.length > 180_000 ? value.slice(0, 180_000) + '\n[Long output shortened]' : value;
  if (depth > 12) return '[Nested data]';
  if (Array.isArray(value)) {
    // Keep the final answer even when a turn contains hundreds of tool items.
    const items = value.length > 500 ? [...value.slice(0, 32), ...value.slice(-468)] : value;
    return items.map(v => bounded(v, depth + 1));
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,bounded(v,depth+1)]));
  return value;
}
export function applyEvent(thread: Thread, method: string, p: any, maxTurns = MAX_TURNS) {
  if (method === 'thread/status/changed') { thread.status = p.status; return; }
  if (method === 'thread/name/updated') { thread.name = p.threadName; return; }
  if (method === 'turn/started' || method === 'turn/completed') {
    const old = thread.turns.find(t => t.id === p.turn.id);
    if (old) {
      const items = [...old.items];
      for (const item of bounded(p.turn.items || [])) {
        const index = items.findIndex(i => i.id === item.id);
        if (index < 0) items.push(item); else items[index] = item;
      }
      Object.assign(old, bounded(p.turn), { items });
    }
    else thread.turns.push({ ...bounded(p.turn), items: bounded(p.turn.items || []) });
    thread.turns = thread.turns.slice(-maxTurns);
    return;
  }
  if (!p.turnId) return;
  let turn = thread.turns.find(t => t.id === p.turnId);
  if (!turn) { turn = { id: p.turnId, status: 'inProgress', items: [] }; thread.turns.push(turn); }
  if (method === 'turn/plan/updated') { turn.plan = bounded(p.plan); return; }
  if (method === 'item/started' || method === 'item/completed') {
    const index = turn.items.findIndex(i => i.id === p.item.id);
    if (index >= 0) turn.items[index] = bounded(p.item); else turn.items.push(bounded(p.item));
    return;
  }
  const item = turn.items.find(i => i.id === p.itemId);
  if (!item || typeof p.delta !== 'string') return;
  if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') item.text = bounded((item.text || '') + p.delta);
  if (method === 'item/commandExecution/outputDelta') item.aggregatedOutput = bounded((item.aggregatedOutput || '') + p.delta);
  if (method === 'item/reasoning/summaryTextDelta') {
    item.summary ||= [];
    const index = Math.min(p.summaryIndex || 0, 50);
    item.summary[index] = bounded((item.summary[index] || '') + p.delta);
  }
}
export const activeTurn = (thread?: Thread) => thread?.turns.slice().reverse().find(t => t.status === 'inProgress');

// The parent supplies completion/task information even before a child transcript
// is opened. Runtime active/error status takes precedence over older messages.
export function agentActivity(thread: Thread, threads: Map<string, Thread>) {
  let task = '', outcome = '';
  const parent = threads.get(thread.parentThreadId || '');
  for (const turn of parent?.turns || []) for (const item of turn.items) {
    if (item.type === 'subAgentActivity' && item.agentThreadId === thread.id) {
      task = item.agentPath?.split('/').filter(Boolean).at(-1) || task;
      outcome = item.kind === 'completed' ? 'Completed' : item.kind === 'interrupted' ? 'Interrupted' : '';
    }
    if (item.type === 'collabAgentToolCall' && item.agentsStates?.[thread.id]) {
      const state = item.agentsStates[thread.id].status;
      outcome = ({completed:'Completed',errored:'Error',shutdown:'Closed',interrupted:'Interrupted'} as Record<string,string>)[state] || '';
    }
  }
  const last = thread.turns.at(-1);
  const status = thread.status?.type === 'systemError' ? 'Error'
    : thread.status?.type === 'active' ? (thread.status.activeFlags?.length ? 'Waiting' : 'Working')
    : last?.status === 'failed' ? 'Error'
    : outcome || (last?.status === 'completed' ? 'Completed' : last?.status === 'interrupted' ? 'Interrupted'
      : !thread.status && activeTurn(thread) ? 'Working' : 'Idle');
  return {task, status};
}
