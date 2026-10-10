import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { TraceJournal, TraceSpan } from './execution-trace.js';

type LogRow={id:number;ts:number;ts_nanos:number;target:string;thread_id:string;process_uuid:string;feedback_log_body:string};
export type ModelSignal={id:string;agentId:string;turnId:string;at:number;kind:'prepare'|'request'|'output'|'done'|'boundary';itemId?:string;itemType?:string;processId?:string};
const value=(text:string,key:string)=>new RegExp('(?:^|[\\s{])'+key.replaceAll('.','\\.')+'=(?:"([^"\\n]*)"|([^\\s}]+))').exec(text)?.slice(1).find(v=>v!==undefined);
// This adapter is deliberately structural. Never retain log bodies, prompts,
// reasoning content, request headers, auth fields, or generated tool arguments.
export function modelSignal(row:LogRow):ModelSignal|null {
  const body=row.feedback_log_body||'';
  let divider=-1,depth=0,quoted=false,escaped=false;
  for(let i=0;i<body.length-1;i++){
    const c=body[i];if(escaped){escaped=false;continue;}if(quoted&&c==='\\'){escaped=true;continue;}if(c==='"'){quoted=!quoted;continue;}
    if(quoted)continue;if(c==='{')depth++;if(c==='}')depth--;
    if(c===':'&&body[i+1]===' '&&depth===0){divider=i;break;}
  }
  if(divider<0||!row.thread_id)return null;
  const context=body.slice(0,divider),message=body.slice(divider+2);
  const turnId=value(context,'turn.id')||value(context,'turn_id');if(!turnId)return null;
  const common={id:`runtime/${row.process_uuid}/${row.id}`,agentId:row.thread_id,turnId,processId:row.process_uuid,at:row.ts*1000+row.ts_nanos/1e6};
  if(row.target==='feedback_tags'&&context.includes('try_run_sampling_request{')){
    if(message.startsWith('model=')&&message.includes('tags_json='))return {...common,kind:'prepare'};
    if(message.startsWith('endpoint=')&&/model_client\.stream_responses/.test(context)&&value(context,'websocket.warmup')!=='true')return {...common,kind:'request'};
  }
  if(row.target==='codex_core::stream_events_utils'){
    if(message.startsWith('Output item ')){
      const itemType=value(message,'item_type'),itemId=value(message,'item_id');
      if(itemId&&['reasoning','message','function_call','custom_tool_call'].includes(itemType||''))return {...common,kind:value(context,'from')==='output_item_done'?'done':'output',itemType,itemId};
    }
    if(message.startsWith('ToolCall:')&&value(context,'from')==='output_item_done')return {...common,kind:'done',itemType:'tool'};
  }
  if(row.target==='codex_core::session::turn'&&message.includes('model_needs_follow_up=')&&message.includes('total_usage_tokens='))return {...common,kind:'boundary'};
  return null;
}
type ModelState={requestId:string;phase?:TraceSpan;outputs:Map<string,TraceSpan>;requested:boolean};
type Context={events:ModelSignal[];seen:Set<string>;dirty:Set<string>;state?:ModelState;spans:Map<string,TraceSpan>};
export class ModelPhases {
  private contexts=new Map<string,Context>();
  constructor(private publish:(span:TraceSpan)=>void,private remove:(id:string)=>void=()=>{}){}
  accept(event:ModelSignal){
    const key=[event.processId||'unknown-process',event.agentId,event.turnId].join('/');
    let context=this.contexts.get(key);if(!context){context={events:[],seen:new Set(),dirty:new Set(),spans:new Map()};this.contexts.set(key,context);}
    if(context.seen.has(event.id))return;context.seen.add(event.id);context.dirty.clear();
    const previous=context.events.at(-1);context.events.push(event);
    if(previous&&(event.at<previous.at||event.at===previous.at&&event.id.localeCompare(previous.id,undefined,{numeric:true})<0)){
      // Rebuild only the affected execution context on a late event, then emit
      // changed identities. Normal streaming processes one event incrementally.
      const old=context.spans;context.spans=new Map();context.state=undefined;
      context.events.sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id,undefined,{numeric:true}));
      for(const e of context.events)this.step(context,e);
      for(const id of old.keys())if(!context.spans.has(id))this.remove(id);
      for(const [id,span] of context.spans)if(JSON.stringify(old.get(id))!==JSON.stringify(span))this.publish(span);
    }else{this.step(context,event);for(const id of context.dirty)this.publish(context.spans.get(id)!);}
    // Bound replay memory to retained trace capacity. Older contexts remain in
    // the journal; a later signal there starts with explicitly partial context.
    let size=[...this.contexts.values()].reduce((n,c)=>n+c.events.length,0);
    while(size>16000&&this.contexts.size>1){const id=this.contexts.keys().next().value!,c=this.contexts.get(id)!;size-=c.events.length;this.contexts.delete(id);}
    if(context.events.length>16000){for(const e of context.events.splice(0,context.events.length-16000)){context.seen.delete(e.id);context.spans.delete(e.id);context.spans.delete(e.id+'/wait');}}
  }
  private step(context:Context,event:ModelSignal){
    const save=(s:TraceSpan)=>{context.spans.set(s.id,s);context.dirty.add(s.id);};
    const close=(s:TraceSpan,direct=false)=>save({...s,end:s.evidence?.shape==='point'?s.start:Math.max(s.start,event.at),status:direct?'completed':'unknown',endTiming:'native',evidence:{...s.evidence!,quality:direct&&s.evidence?.startBoundary==='Output item added log'?'measured':'inferred',endBoundary:direct?'Output item done log':'Next lifecycle marker; completion inferred',notes:[...s.evidence!.notes,...(event.at<s.start?['Clock reversed; negative duration unavailable.']:[])]}});
    let state=context.state;
    if(state&&(event.kind==='prepare'||event.kind==='request'&&state.requested)){
      if(state.phase)close(state.phase);for(const s of state.outputs.values())close(s);state=undefined;
    }
    if(!state)context.state=state={requestId:event.id,outputs:new Map(),requested:false};
    const open=(kind:string,label:string,executionState:TraceSpan['executionState'],point=false):TraceSpan=>({id:event.id,agentId:event.agentId,turnId:event.turnId,parentSpanId:null,category:['modelWait','modelPreparation'].includes(kind)?'waiting':point?'llm':'unknown',kind,label,start:event.at,end:point?event.at:null,status:point?'completed':'running',timing:'native',executionState,relatedAgentIds:[],evidence:{shape:point?'point':'span',quality:point?'measured':'inferred',source:'Codex runtime log',clock:'container wall clock',resolutionMs:1,startBoundary:kind==='modelPreparation'?'Sampling configuration marker':kind==='modelWait'?'Endpoint / next-output marker':'Output item added log',correlation:'inferred',notes:['Sampling attempt correlation reconstructed from process, thread, turn and ordered markers; not a provider request ID.',kind==='modelWait'?'Request lifecycle in flight; endpoint logging is not a confirmed wire send. First token, queueing and remote compute are not measured.':kind==='modelPreparation'?'Local interval between sampling and endpoint markers; full request preparation is not measured.':point?'Reasoning output observed; no continuous reasoning duration is established.':'Output item lifetime, not a measurement of continuous model compute or token streaming.']},metadata:{source:'Codex runtime log',modelRequestId:state!.requestId,requestIdSource:'Structure sampling-attempt correlation',runtimeItemId:event.itemId,processId:event.processId,modelRequest:event.kind==='request'}});
    if(event.kind==='prepare'||event.kind==='request'){
      if(state.phase)close(state.phase);
      const s=open(event.kind==='prepare'?'modelPreparation':'modelWait',event.kind==='prepare'?'Preparing request (observed markers)':'Model request in flight','requestInFlight');
      if(event.kind==='prepare')s.executionState='preparingRequest';else state.requested=true;
      state.phase=s;save(s);
    }
    if(event.kind==='output'){
      if(state.phase){close(state.phase);state.phase=undefined;}
      const tool=['function_call','custom_tool_call'].includes(event.itemType||''),reason=event.itemType==='reasoning';
      const s=open(tool?'modelToolCall':reason?'modelReasoning':'modelResponse',tool?'Tool-call output lifecycle':reason?'Reasoning output observed':'Response output lifecycle',reason?'reasoningOutput':'unknownModel',reason);
      state.outputs.set(event.itemId!,s);save(s);
    }
    if(event.kind==='done'){
      const candidates=event.itemId?[state.outputs.get(event.itemId)].filter(Boolean) as TraceSpan[]:[...state.outputs.values()].filter(s=>s.kind==='modelToolCall');
      if(candidates.length===1){const s=candidates[0];close(s,!!event.itemId);for(const [id,x] of state.outputs)if(x.id===s.id)state.outputs.delete(id);}
      else if(event.itemId){const s=open('modelOutputEvent','Output completion observed','unknownModel',true);s.evidence!.quality='unavailable';s.evidence!.startBoundary='Completion only; output start missing';save(s);}
      // No fake continuous reasoning or tool-dispatch phase. Any remainder is
      // an inferred request lifecycle with unobserved internal activity.
      if(!state.outputs.size&&!state.phase&&state.requested){state.phase={...open('modelWait','Model request in flight','requestInFlight'),id:event.id+'/wait'};save(state.phase);}
    }
    if(event.kind==='boundary'){
      if(state.phase)close(state.phase);for(const s of state.outputs.values())close(s);context.state=undefined;
    }
  }
}

// Read the existing, local Codex log database. No tracing reconfiguration, OTel
// collector, network interception, or app-server restart is required.
export class RuntimeModelReader {
  private db?:DatabaseSync;
  private retryAt=0;
  private cursors=new Map<string,number>();
  private phases:ModelPhases;
  private pending=new Map<string,TraceSpan>();private removed=new Set<string>();
  constructor(private home:string,private journal:TraceJournal){this.phases=new ModelPhases(span=>this.pending.set(span.id,span),id=>{this.pending.delete(id);this.removed.add(id);});}
  poll(now=Date.now()){
    if(now<this.retryAt)return;
    try{
      if(!this.db){this.db=new DatabaseSync(join(this.home,'logs_2.sqlite'),{readOnly:true});this.db.exec('PRAGMA busy_timeout=0');}
      for(const agent of this.journal.agents.values()){
        if(!this.journal.relevant(agent.id))continue;
        const after=this.cursors.get(agent.id)||0;
        const rows=this.db.prepare(`SELECT id,ts,ts_nanos,target,thread_id,process_uuid,substr(feedback_log_body,1,16384) AS feedback_log_body FROM logs
          WHERE thread_id=? AND id>? AND ts>=? AND target IN ('feedback_tags','codex_core::stream_events_utils','codex_core::session::turn')
          ORDER BY id LIMIT 1000`).all(agent.id,after,Math.floor((now-86400000)/1000)) as LogRow[];
        for(const row of rows){const signal=modelSignal(row);if(signal)this.phases.accept(signal);this.cursors.set(agent.id,row.id);}
        for(const id of this.removed)this.journal.removeModelSpan(id);this.removed.clear();
        // Replay a batch before publishing: an intermediate open phase must not
        // erase later unknown intervals that its eventual completion excludes.
        for(const [id,span] of this.pending)if(span.agentId===agent.id&&(span.end!==null||rows.length<1000)){this.journal.recordModelSpan(span);this.pending.delete(id);}
      }
    }catch{this.db?.close();this.db=undefined;this.retryAt=now+5000;}
  }
  close(){this.db?.close();this.db=undefined;}
}
