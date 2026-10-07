import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { TraceJournal, TraceSpan } from './execution-trace.js';

type LogRow={id:number;ts:number;ts_nanos:number;target:string;thread_id:string;process_uuid:string;feedback_log_body:string};
export type ModelSignal={id:string;agentId:string;turnId:string;at:number;kind:'prepare'|'request'|'output'|'done'|'boundary';itemId?:string;itemType?:string};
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
  const common={id:`runtime/${row.process_uuid}/${row.id}`,agentId:row.thread_id,turnId,at:row.ts*1000+row.ts_nanos/1e6};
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
type ModelState={turnId:string;requestId:string;phase?:TraceSpan;outputs:Map<string,TraceSpan>};
export class ModelPhases {
  private states=new Map<string,ModelState>();
  constructor(private publish:(span:TraceSpan)=>void){}
  accept(event:ModelSignal){
    let state=this.states.get(event.agentId);
    const close=(s:TraceSpan)=>this.publish({...s,end:Math.max(s.start,event.at),status:'completed',endTiming:'native'});
    if(state&&(state.turnId!==event.turnId||event.kind==='prepare')){
      if(state.phase)close(state.phase);for(const span of state.outputs.values())close(span);
      this.states.delete(event.agentId);state=undefined;
    }
    if(!state){state={turnId:event.turnId,requestId:event.id,outputs:new Map()};this.states.set(event.agentId,state);}
    const open=(kind:string,label:string):TraceSpan=>({id:event.id,agentId:event.agentId,turnId:event.turnId,parentSpanId:null,category:'llm',kind,label,start:event.at,end:null,status:'running',timing:'native',relatedAgentIds:[],metadata:{source:'Codex runtime log',modelRequestId:state!.requestId,modelRequest:event.kind==='prepare',note:'Runtime lifecycle timestamps. Waiting includes provider/network latency; it does not distinguish remote queueing from compute.'}});
    if(event.kind==='prepare'||event.kind==='request'){
      if(state.phase)close(state.phase);
      state.phase=open(event.kind==='prepare'?'modelPreparation':'modelWait',event.kind==='prepare'?'Preparing model request':'Waiting for model');this.publish(state.phase);
    }
    if(event.kind==='output'){
      if(state.phase){close(state.phase);state.phase=undefined;}
      const tool=event.itemType==='function_call'||event.itemType==='custom_tool_call';
      const span=open(tool?'modelToolCall':event.itemType==='reasoning'?'modelReasoning':'modelResponse',tool?'Model generating tool call':event.itemType==='reasoning'?'Model reasoning output':'Model generating response');
      state.outputs.set(event.itemId!,span);this.publish(span);
    }
    if(event.kind==='done'){
      const candidates=event.itemId?[state.outputs.get(event.itemId)].filter(Boolean) as TraceSpan[]:[...state.outputs.values()].filter(s=>s.kind==='modelToolCall');
      if(candidates.length===1){const span=candidates[0];close(span);for(const [id,s] of state.outputs)if(s.id===span.id)state.outputs.delete(id);
        if(span.kind==='modelReasoning'&&!state.outputs.size){state.phase={...open('modelWait','Waiting for model'),id:event.id+'/wait'};this.publish(state.phase);}
      }
    }
    if(event.kind==='boundary'){
      if(state.phase)close(state.phase);for(const span of state.outputs.values())close(span);this.states.delete(event.agentId);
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
  private pending=new Map<string,TraceSpan>();
  constructor(private home:string,private journal:TraceJournal){this.phases=new ModelPhases(span=>this.pending.set(span.id,span));}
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
        // Replay a batch before publishing: an intermediate open phase must not
        // erase later unknown intervals that its eventual completion excludes.
        for(const [id,span] of this.pending)if(span.agentId===agent.id&&(span.end!==null||rows.length<1000)){this.journal.recordModelSpan(span);this.pending.delete(id);}
      }
    }catch{this.db?.close();this.db=undefined;this.retryAt=now+5000;}
  }
  close(){this.db?.close();this.db=undefined;}
}
