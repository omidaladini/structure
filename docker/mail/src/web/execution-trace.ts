import {evidence, normalizeSpan, type ExecutionState, type TimingEvidence} from './trace-semantics.js';
import type { Thread, Item } from './state.js';
export type Category = 'llm' | 'tool' | 'agent' | 'user' | 'waiting' | 'error' | 'unknown';
export type Timing = 'native' | 'observed' | 'sampled' | 'unavailable' | 'legacy';
export type SpanStatus = 'running' | 'completed' | 'error' | 'interrupted' | 'unknown';
export type TraceSpan = {
  id:string; agentId:string; turnId:string|null; parentSpanId:string|null;
  category:Category; kind:string; label:string; start:number; end:number|null;
  status:SpanStatus; timing:Timing; endTiming?:Timing; durationMs?:number;
  executionState?:ExecutionState; evidence?:TimingEvidence;
  relatedAgentIds:string[]; metadata:Record<string,any>;
};
export type TraceAgent = {id:string; parentId:string|null; name:string; task:string; start:number; status:string; observedAt:number};
export type TraceTurn = {id:string; agentId:string; nativeId:string; start:number; end:number|null; status:string; timing:Timing; endTiming?:Timing; resolutionMs?:number};
export type TraceSnapshot = {version:2; runId:string|null; at:number; revision:number; agents:TraceAgent[]; turns:TraceTurn[]; spans:TraceSpan[]; dropped:number; modelCalls:number|null};
export type TraceDelta = Omit<TraceSnapshot,'version'> & {removed:string[]; removedAgents?:string[]; removedTurns?:string[]};
const DAY=86400_000;
export const TRACE_LIMIT=8000;
export const text=(v:unknown,n=180):string => String(v??'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trim().slice(0,n);
const stamp=(v:any):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
function preview(v:any,n=6000):string {if(v===undefined||v===null)return '';return text(typeof v==='string'?v:JSON.stringify(v),n);}
const turnKey=(agent:string,id:string)=>`${agent}/turn/${id}`;
const itemKey=(agent:string,turn:string,id:string)=>`${turnKey(agent,turn)}/item/${id}`;
const toolTypes=new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView','imageGeneration']);
function describe(item:Item):Pick<TraceSpan,'category'|'kind'|'label'|'metadata'|'relatedAgentIds'> {
  let category:Category='unknown',kind=item.type,label=item.type;
  const metadata:Record<string,any>={itemType:item.type};
  if(toolTypes.has(item.type)) {category='tool';metadata.toolCall=true;}
  if(item.type==='commandExecution') {
    const actions=item.commandActions||[];const action=actions.length===1?actions[0]:null;
    kind=action?.type==='read'?'fileRead':action?.type==='search'?'search':'shellCommand';
    label=action?.type==='read'?`Read ${action.path||action.name}`:action?.type==='search'?`Search ${action.query||action.path||item.command}`:item.command;
    Object.assign(metadata,{command:text(item.command,2000),cwd:item.cwd,output:preview(item.aggregatedOutput),exitCode:item.exitCode,processId:item.processId,actions:preview(actions)});
  } else if(item.type==='fileChange') {kind='fileWrite';label='Edit '+(item.changes||[]).map((c:any)=>c.path).join(', ');metadata.input=preview(item.changes);}
  else if(item.type==='mcpToolCall'||item.type==='dynamicToolCall') {kind='toolCall';label=[item.server||item.namespace,item.tool].filter(Boolean).join(' / ');Object.assign(metadata,{tool:item.tool,input:preview(item.arguments),output:preview(item.result||item.contentItems),error:preview(item.error)});}
  else if(item.type==='webSearch'){kind='search';label='Search '+(item.query||item.action?.query||item.action?.url||'web');metadata.input=preview(item.action);}
  else if(item.type==='imageView'){label='View '+item.path;}
  else if(item.type==='imageGeneration'){label='Generate image';}
  else if(item.type==='reasoning'){category='llm';kind='reasoningOutput';label=text(item.summary?.join(' '),140)||'Reasoning output';metadata.output=preview(item.summary);metadata.note='Public reasoning output, not a complete inference request.';}
  else if(item.type==='agentMessage'){category='llm';kind='responseOutput';label=item.phase==='final_answer'?'Generate final response':'Write update';metadata.output=preview(item.text);metadata.note='Response output, not a model-call boundary.';}
  else if(item.type==='plan'){category='llm';kind='planOutput';label='Write plan';metadata.output=preview(item.text);}
  else if(item.type==='userMessage'){category='user';kind='message';label='User message';metadata.input=preview((item.content||[]).filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('\n'));}
  else if(item.type==='collabAgentToolCall') {
    category=item.tool==='wait'?'waiting':'agent';kind=({spawnAgent:'agentSpawn',wait:'agentWait',sendInput:'agentMessageSend',sendMessage:'agentMessageSend',followupTask:'agentMessageSend'} as any)[item.tool]||'agentControl';
    label=({spawnAgent:'Spawn agent',wait:'Wait for agents',sendInput:'Send input',sendMessage:'Send message',followupTask:'Assign follow-up',closeAgent:'Close agent',interruptAgent:'Interrupt agent',resumeAgent:'Resume agent',listAgents:'List agents'} as any)[item.tool]||item.tool;
    Object.assign(metadata,{tool:item.tool,input:preview(item.prompt),agentsStates:preview(item.agentsStates),toolCall:true});
  } else if(item.type==='subAgentActivity'){category='agent';kind='agentNotification';label=`Agent ${item.kind}`;metadata.note='Parent received a child activity notification.';}
  else if(item.type==='sleep'){category='waiting';kind='sleep';label='Wait';metadata.input=preview(item);}
  else if(item.type==='contextCompaction'){kind='compaction';label='Compact context';}
  else if(item.type==='hookPrompt'){category='user';label='Hook context';}
  return {category,kind,label:text(label)||'Unlabelled runtime item',metadata,relatedAgentIds:(item.receiverThreadIds|| (item.agentThreadId?[item.agentThreadId]:[])).slice(0,32)};
}

// One recorder for native events and explicitly marked passive observations.
export class TraceJournal {
  agents=new Map<string,TraceAgent>(); turns=new Map<string,TraceTurn>(); spans=new Map<string,TraceSpan>();
  runId:string|null=null; revision=0; dropped=0; at=0;
  private dirtyAgents=new Set<string>();private dirtyTurns=new Set<string>();private dirtySpans=new Set<string>();private removed=new Set<string>();
  private continuations=new Map<string,string>();
  private outputObservations=new Map<string,{first:number;last:number;count:number;streaming:boolean}>();
  private removedAgents=new Set<string>();private removedTurns=new Set<string>();
  private evicted=new Set<string>();
  constructor(saved?:any) {
    if(saved?.version===2){
      this.runId=saved.runId;this.revision=saved.revision||0;this.at=saved.at||0;this.dropped=saved.dropped||0;
      for(const a of saved.agents||[])this.agents.set(a.id,a);
      for(const t of saved.turns||[])this.turns.set(t.id,{...t,end:t.end??saved.at,status:t.end===null?'unknown':t.status});
      for(const raw of saved.spans||[]){const s=normalizeSpan(raw.kind==='toolDispatch'?{...raw,kind:'runtimeWait',category:'unknown',label:'Unattributed runtime interval',evidence:undefined}:raw);this.spans.set(s.id,s.end===null?{...s,end:Math.max(s.start,saved.at),status:'unknown',endTiming:'observed',evidence:{...evidence(s),quality:'inferred',endBoundary:'Recording stopped; completion unobserved'},metadata:{...s.metadata,gap:'Recording stopped before completion'}}:s);}
    } else if(saved?.version===1){
      this.at=saved.at||0;
      for(const r of saved.rows||[]){
        this.agents.set(r.id,{id:r.id,parentId:r.parentId,name:r.name,task:r.task,start:r.spans[0]?.start||saved.at,status:'unknown',observedAt:r.observedAt});
        for(const s of r.spans||[])this.spans.set(s.id,{id:s.id,agentId:r.id,turnId:null,parentSpanId:null,category:({model:'llm',input:'user',idle:'waiting'} as any)[s.kind]||s.kind,kind:'legacy',label:s.label,start:s.start,end:s.end??r.observedAt,status:'unknown',timing:'legacy',relatedAgentIds:[],metadata:{note:'Migrated coarse activity interval; individual operations were not recorded.',output:preview(s.details)}});
      }
    }
  }
  private put<T extends {id:string}>(map:Map<string,T>,dirty:Set<string>,value:T){if(JSON.stringify(map.get(value.id))===JSON.stringify(value))return;map.set(value.id,value);dirty.add(value.id);this.revision++;}
  agent(thread:Partial<Thread>&{id:string},at:number) {
    if(thread.ephemeral)return;
    this.at=Math.max(this.at,at);const old=this.agents.get(thread.id);
    const status=thread.status?.type==='active'?'running':thread.status?.type==='systemError'?'error':thread.status?.type==='notLoaded'?'unavailable':thread.status?.type||old?.status||'unknown';
    const next={id:thread.id,parentId:thread.parentThreadId??old?.parentId??null,name:text((thread.parentThreadId||old?.parentId)?thread.agentNickname||thread.name||(old?.parentId?old.name:null)||'Agent '+thread.id.slice(-6):'Codex',80),task:text(thread.preview||old?.task,400),start:old?.start??(stamp(thread.createdAt)?thread.createdAt*1000:at),status,observedAt:old?.observedAt||at};
    if(JSON.stringify({...old,observedAt:0})!==JSON.stringify({...next,observedAt:0})) {next.observedAt=at;this.put(this.agents,this.dirtyAgents,next);
      // A child can emit before its spawn reference arrives. Replay its retained
      // trace when the ancestry becomes known, even if it has already finished.
      if(next.parentId!==old?.parentId){for(const agent of this.agents.values())if(this.relevant(agent.id))this.dirtyAgents.add(agent.id);for(const span of this.spans.values())if(this.relevant(span.agentId))this.dirtySpans.add(span.id);for(const turn of this.turns.values())if(this.relevant(turn.agentId))this.dirtyTurns.add(turn.id);}
    }
  }
  private span(value:TraceSpan){
    this.removed.delete(value.id);value.label=text(value.label);value.evidence??=evidence(value);
    if(value.end!==null&&value.end<value.start){value={...value,metadata:{...value.metadata,reversedEnd:value.end},end:value.start,evidence:{...value.evidence,shape:'point',quality:'unavailable',notes:[...value.evidence.notes,'Completion precedes start; clock/order conflict. Duration unavailable.']}};}
    this.put(this.spans,this.dirtySpans,value);
    if(value.metadata.itemType){const runtime=[...this.spans.values()].find(s=>s.agentId===value.agentId&&s.turnId===value.turnId&&s.metadata.runtimeItemId&&value.id.endsWith('/item/'+s.metadata.runtimeItemId));
      if(runtime&&!runtime.metadata.duplicateOf)this.recordModelSpan(runtime);
    }
  }
  private finish(s:TraceSpan,at:number,status:SpanStatus='completed',timing:Timing='observed'){if(s.end!==null)return;this.span({...s,end:Math.max(s.start,at),status,endTiming:timing,evidence:{...evidence(s),quality:'inferred',endBoundary:'Closed by turn / observation boundary; operation completion missing'}});}
  private turn(agentId:string,turn:any,at:number,sampled:boolean){
    const id=turnKey(agentId,turn.id),old=this.turns.get(id);
    const lateStart=turn.status==='inProgress'&&old?.end!=null&&old.status!=='unknown';
    const end=lateStart?old.end:stamp(turn.completedAt)?turn.completedAt*1000:turn.status==='inProgress'?null:old?.end??at;
    this.put(this.turns,this.dirtyTurns,{id,agentId,nativeId:turn.id,start:stamp(turn.startedAt)?turn.startedAt*1000:old?.start??at,end,status:lateStart?old.status:turn.status||old?.status||'unknown',timing:stamp(turn.startedAt)?'native':old?.timing||(sampled?'sampled':'observed'),resolutionMs:stamp(turn.startedAt)?1000:old?.resolutionMs||1,endTiming:end===null?undefined:stamp(turn.completedAt)?'native':old?.endTiming||(sampled?'sampled':'observed')});
  }
  private item(agentId:string,turnId:string,item:Item,at:number,phase:'start'|'finish'|'sample',nativeAt?:number,sampleRunning?:boolean){
    if(!item?.id)return;
    const base=itemKey(agentId,turnId,item.id);let id=this.continuations.get(base)||base;let old=this.spans.get(id);
    if(this.evicted.has(id))return;
    const done=phase==='finish'||(phase==='sample'&&!(sampleRunning??(item.status==='inProgress')));
    if(old?.metadata.gap&&!done){id=base+'/continued/'+at;this.continuations.set(base,id);old=undefined;}
    const info=describe(item);if(old?.end!=null&&phase==='start'){info.metadata={...info.metadata,...old.metadata};info.label=old.label;}const time=stamp(nativeAt)?nativeAt:at;
    const failed=item.status==='failed'||item.status==='errored'||item.success===false||!!item.error||(typeof item.exitCode==='number'&&item.exitCode!==0);
    const duration=stamp(item.durationMs)?item.durationMs:old?.durationMs;
    let start=old?.start??time, timing:Timing=old?.timing||(phase==='sample'?(done?'unavailable':'sampled'):stamp(nativeAt)?'native':'observed');
    if(phase==='start'&&stamp(nativeAt)&&!this.continuations.has(base)){start=nativeAt;timing='native';}
    if(!old&&done&&phase==='finish'&&duration!==undefined){start=Math.max(0,time-duration);timing=stamp(nativeAt)?'native':'observed';}
    if (!old && done && duration===undefined) timing='unavailable';
    let end=done?(stamp(nativeAt)?nativeAt:Math.max(start,old?.end??time)):old?.end??null;
    const point=['reasoning','userMessage','subAgentActivity'].includes(item.type)||timing==='unavailable'||end===start;
    const actualEnd=end;if(point)end=start;
    const output=['agentMessage','plan'].includes(item.type),observation=this.outputObservations.get(base),streaming=output&&(old?.metadata.streamingObserved===true||observation?.streaming===true);
    if(output){info.category='unknown';if(streaming){start=old?.metadata.firstOutputObservedAt??observation!.first;info.category='llm';if(done)end=Math.max(start,phase==='sample'&&old?.end!=null?old.end:at);}}
    const directStart=timing==='native'&&(phase==='start'||old?.evidence?.startBoundary==='item/started timestamp');
    const directEnd=done&&stamp(nativeAt)||old?.endTiming==='native';
    const quality:TimingEvidence['quality']=timing==='unavailable'?'unavailable':directStart&&directEnd?'measured':'inferred';
    const timingEvidence:TimingEvidence={shape:point?'point':'span',quality,source:phase==='sample'&&!old?'Structure history snapshot':'Codex app-server',clock:timing==='native'?'container wall clock':'Structure wall clock',resolutionMs:1,startBoundary:directStart?'item/started timestamp':!old&&done&&duration!==undefined?'Completion minus reported duration':old?.evidence?.startBoundary||'First observation',endBoundary:done?(stamp(nativeAt)?'item/completed timestamp':'Completion observed on refresh'):old?.evidence?.endBoundary,correlation:'exact',notes:[...(item.type==='reasoning'?['Reasoning item observation; not continuous reasoning or model compute.']:[]),...(!directStart||!directEnd?['One or both lifecycle boundaries were reconstructed or observed after the event.']:[])]};
    this.span({id,agentId,turnId,parentSpanId:old?.parentSpanId??null,...info,start,end,executionState:output?(streaming?'generating':'unknownModel'):undefined,evidence:streaming?{...timingEvidence,quality:'inferred',clock:'Structure receipt clock',startBoundary:'First output delta received',endBoundary:done?'Item completion received':undefined,notes:['Observed streaming lifecycle; pauses between deltas and server compute are not measurable.']}:timingEvidence,status:failed?'error':phase==='finish'?'completed':old?.end!=null?old.status:done?'completed':'running',timing,endTiming:done?(stamp(nativeAt)?'native':old?.endTiming||(phase==='sample'?'sampled':'observed')):old?.endTiming,durationMs:duration,metadata:{...old?.metadata,...info.metadata,...(observation?{firstOutputObservedAt:observation.first,lastOutputObservedAt:observation.last,outputObservationCount:observation.count,streamingObserved:streaming}:{}),operationId:base,...(stamp(nativeAt)?phase==='start'?{nativeStartedAtMs:nativeAt}:{nativeCompletedAtMs:nativeAt}:{}),...(point?{lifecycleEnd:actualEnd}:{}),...(timing==='unavailable'?{note:'Item found in history. Its position is first observation, not execution time.'}:{}),...(id!==base?{gap:'Continued after a recording gap; earlier timing is retained separately'}:{})}});
    for(const target of info.relatedAgentIds){
      if(item.tool==='spawnAgent')this.agent({id:target,parentThreadId:agentId,preview:item.prompt},at);
      else if(item.type==='subAgentActivity'&&!this.agents.has(target))this.agent({id:target,parentThreadId:agentId,agentNickname:item.agentPath?.split('/').at(-1)},at);
    }
  }
  ingest(method:string,p:any,at:number){
    this.at=Math.max(this.at,at);const agentId=p.threadId||p.thread?.id;
    if(method==='thread/started'){this.agent(p.thread,at);return;}
    if(!agentId)return;
    if(!this.agents.has(agentId))this.agent({id:agentId},at);
    if(method==='thread/closed'||(method==='thread/status/changed'&&p.status?.type==='notLoaded'))this.unavailable(agentId,at);
    if(method==='thread/status/changed')this.agent({id:agentId,status:p.status},at);
    if(method==='thread/name/updated')this.agent({id:agentId,name:p.threadName},at);
    if(method==='turn/started'||method==='turn/completed'){
      this.turn(agentId,p.turn,at,false);
      for(const item of p.turn.items||[])if(!this.spans.has(itemKey(agentId,p.turn.id,item.id)))this.item(agentId,p.turn.id,item,at,'sample',undefined,p.turn.status==='inProgress'&&item.status==='inProgress');
      if(method==='turn/completed') {
        for(const s of this.spans.values())if(s.agentId===agentId&&s.turnId===p.turn.id&&s.end===null&&s.kind!=='backgroundCommand')this.finish(s,at,p.turn.status==='failed'?'error':p.turn.status==='interrupted'?'interrupted':s.kind==='runtimeWait'?'completed':'unknown');
        if(p.turn.error)this.error(agentId,p.turn.id,p.turn.error,at);
      }
    }
    if(method==='item/started'||method==='item/completed')this.item(agentId,p.turnId,p.item,at,method==='item/started'?'start':'finish',method==='item/started'?p.startedAtMs:p.completedAtMs);
    if(method==='hook/started'||method==='hook/completed'){
      const run=p.run,id=`${agentId}/hook/${run.id}`,old=this.spans.get(id),done=method==='hook/completed';
      const rawStart=stamp(run.startedAt)?run.startedAt*1000:old?.start??at,rawEnd=stamp(run.completedAt)?run.completedAt*1000:at;
      const reported=stamp(run.durationMs)?run.durationMs:old?.durationMs;
      const finished=done||old?.end!==null&&old?.end!==undefined;
      const finishAt=done?(reported!==undefined?rawStart+reported:Math.max(rawStart,rawEnd)):old?.end??null;
      this.span({id,agentId,turnId:p.turnId||null,parentSpanId:null,category:run.status==='failed'?'error':'tool',kind:'hook',executionState:'hook',label:`${run.eventName} hook`,start:rawStart,end:finishAt,status:old?.end!=null&&!done?old.status:run.status==='failed'?'error':done?'completed':'running',timing:stamp(run.startedAt)?'native':'observed',endTiming:finished?'observed':undefined,durationMs:reported,relatedAgentIds:[],evidence:{shape:finishAt===rawStart&&reported===undefined?'point':'span',quality:'inferred',source:'Codex app-server hook summary',clock:'container wall clock',resolutionMs:1000,startBoundary:'Hook startedAt, truncated to seconds',endBoundary:finished?'Start plus reported duration; subsecond position unknown':undefined,correlation:'exact',notes:['Reported duration is measured separately. Timeline placement is uncertain within one second; native timestamps are preserved in metadata.']},metadata:{hookStatus:run.status,output:preview(run.entries),description:text(run.statusMessage),nativeStartedAtMs:rawStart,nativeCompletedAtMs:done?rawEnd:old?.metadata.nativeCompletedAtMs,note:'Synchronous hook only; asynchronous hook execution is not exposed.'}});
    }
    if(['item/agentMessage/delta','item/plan/delta','item/reasoning/summaryTextDelta','item/reasoning/textDelta'].includes(method)){
      const id=itemKey(agentId,p.turnId,p.itemId),s=this.spans.get(id),old=this.outputObservations.get(id);
      this.outputObservations.set(id,{first:Math.min(old?.first??at,at),last:Math.max(old?.last??at,at),count:(old?.count||0)+1,streaming:old?.streaming||!s||s.end===null});
      while(this.outputObservations.size>TRACE_LIMIT)this.outputObservations.delete(this.outputObservations.keys().next().value!);
      if(s){const reasoning=s.kind==='reasoningOutput',first=s.metadata.firstOutputObservedAt??at;
        const live=s.end===null;
        this.span({...s,...(!reasoning&&live?{start:first,category:'llm' as Category,executionState:'generating' as ExecutionState,evidence:{...evidence(s),quality:'inferred' as const,clock:'Structure receipt clock',startBoundary:'First output delta received',notes:['Observed streaming lifecycle, not continuous model compute. No provider first-token timestamp.']}}:{}),metadata:{...s.metadata,lifecycleStartedAt:s.metadata.lifecycleStartedAt??s.start,firstOutputObservedAt:first,streamingObserved:s.metadata.streamingObserved||!reasoning&&live,lastOutputObservedAt:at,outputObservationCount:(s.metadata.outputObservationCount||0)+1,outputClock:'Structure receipt clock; not provider first-token time'}});
      }
    }
    if(method==='error')this.error(agentId,p.turnId,p.error,at);
  }
  error(agentId:string,turnId:string|null,error:any,at:number){const id=`${agentId}/${turnId}/error/${text(error?.message||error,100)}`;if(this.spans.has(id))return;this.span({id,agentId,turnId,parentSpanId:null,category:'error',kind:'error',label:text(error?.message||error)||'Runtime error',start:at,end:at,status:'error',timing:'observed',relatedAgentIds:[],metadata:{error:preview(error)}});}
  reconcile(thread:Thread,at:number,requests:any[]=[],background:any[]=[],sampled=true){
    this.agent(thread,at);
    for(const turn of thread.turns){
      this.turn(thread.id,turn,at,sampled);
      for(const item of turn.items){
        const existing=this.spans.get(this.continuations.get(itemKey(thread.id,turn.id,item.id))||itemKey(thread.id,turn.id,item.id));
        if(!existing||existing.end===null||item.type==='reasoning'||(existing.metadata.gap&&item.status==='inProgress')||item.status==='failed')this.item(thread.id,turn.id,item,at,'sample',undefined,turn.status==='inProgress'&&(item.status==='inProgress'||(!item.status&&(existing?.end===null||item===turn.items.at(-1)))));
      }
      if(turn.status!=='inProgress')for(const s of this.spans.values())if(s.agentId===thread.id&&s.turnId===turn.id&&s.end===null&&s.kind!=='backgroundCommand')this.finish(s,at,turn.status==='failed'?'error':'unknown',sampled?'sampled':'observed');
    }
    const turn=thread.turns.slice().reverse().find(t=>t.status==='inProgress');
    const pending=requests.filter(r=>r.params?.threadId===thread.id);
    const requestIds=new Set<string>();
    for(const request of pending){const id=`${thread.id}/request/${request.id}`;requestIds.add(id);if(!this.spans.has(id))this.span({id,agentId:thread.id,turnId:request.params.turnId||turn?.id||null,parentSpanId:request.params.itemId&&turn?itemKey(thread.id,turn.id,request.params.itemId):null,category:'user',kind:'userInput',label:request.method?.includes('Approval')?'Waiting for approval':'Waiting for your input',start:at,end:null,status:'running',timing:'observed',relatedAgentIds:[],metadata:{input:preview(request.params.questions||request.params.reason)}});}
    for(const s of this.spans.values())if(s.agentId===thread.id&&s.kind==='userInput'&&s.end===null&&!requestIds.has(s.id))this.finish(s,at);
    const bgIds=new Set<string>();
    for(const proc of background){const id=`${thread.id}/process/${proc.processId||proc.itemId}`;bgIds.add(id);const old=this.spans.get(id);
      if(!old||old.end===null)this.span({id,agentId:thread.id,turnId:old?.turnId||turn?.id||null,parentSpanId:old?.parentSpanId||[...this.spans.values()].find(s=>s.agentId===thread.id&&s.metadata.processId===proc.processId&&s.kind!=='backgroundCommand')?.id||null,category:'tool',kind:'backgroundCommand',label:text(proc.command)||'Background command',start:old?.start||at,end:null,status:'running',timing:'sampled',relatedAgentIds:[],metadata:{command:text(proc.command,2000),processId:proc.processId,note:'Process inventory observed on refresh; may overlap its command call.'}});
    }
    for(const s of this.spans.values())if(s.agentId===thread.id&&s.kind==='backgroundCommand'&&s.end===null&&!bgIds.has(s.id))this.finish(s,at,'unknown','sampled');
    const open=[...this.spans.values()].filter(s=>s.agentId===thread.id&&s.end===null&&s.kind!=='runtimeWait'&&s.kind!=='backgroundCommand');
    const wait=[...this.spans.values()].find(s=>s.agentId===thread.id&&s.end===null&&s.kind==='runtimeWait');
    if(wait&&(!turn||open.length))this.finish(wait,at);
    if(turn&&!open.length&&!wait){const id=`${thread.id}/${turn.id}/gap/${at}/${this.revision}`;this.span({id,agentId:thread.id,turnId:turn.id,parentSpanId:null,category:'unknown',kind:'runtimeWait',label:'Awaiting runtime events',start:at,end:null,status:'running',timing:sampled?'sampled':'observed',relatedAgentIds:[],metadata:{note:'Active turn without an observable item. May include model latency or unreported work; not a measured inference call.'}});}
  }
  removeModelSpan(id:string){if(!id.startsWith('runtime/'))return;if(this.spans.delete(id)){this.dirtySpans.delete(id);this.removed.add(id);this.revision++;}}
  recordModelSpan(span:TraceSpan){
    const turn=this.turns.get(turnKey(span.agentId,span.turnId!));
    if(span.end===null&&turn?.end!=null&&turn.status!=='unknown')span={...span,end:Math.max(span.start,turn.end),endTiming:'observed',status:'unknown',evidence:{...evidence(span),quality:'inferred',endBoundary:'Turn ended; request completion not observed'}};
    const native=span.metadata.runtimeItemId?this.spans.get(itemKey(span.agentId,span.turnId!,span.metadata.runtimeItemId)):undefined;
    if(native){
      const clockOffsetMs=span.start-(native.metadata.nativeStartedAtMs??native.metadata.lifecycleStartedAt??native.start),notes=[...evidence(span).notes];
      if(Math.abs(clockOffsetMs)>1000)notes.push('Matching item clocks differ by over one second; no offset correction applied.');
      span={...span,metadata:{...span.metadata,duplicateOf:native.id,clockOffsetMs},evidence:{...evidence(span),notes}};
      this.put(this.spans,this.dirtySpans,span);
      this.span({...native,metadata:{...native.metadata,modelRequestId:span.metadata.modelRequestId,requestIdSource:span.metadata.requestIdSource,runtimeEvidenceId:span.id,clockOffsetMs},evidence:{...evidence(native),notes:[...evidence(native).notes,...(Math.abs(clockOffsetMs)>1000?['Runtime/app-server timestamp discrepancy; causal timing uncertain.']:[])]}});
    }
    this.span(span);
    if(span.end===null||span.evidence?.shape==='point')return;
    // Replace only the parts of an unknown interval explained by native model
    // telemetry. Preserve any genuinely uncovered interval and its identity.
    for(const gap of [...this.spans.values()]){
      if(!['runtimeWait','toolDispatch'].includes(gap.kind)||gap.agentId!==span.agentId||gap.turnId!==span.turnId)continue;
      const begin=Math.max(gap.start,span.start),end=Math.min(gap.end??Infinity,span.end??Infinity);
      if(end<=begin)continue;
      this.spans.delete(gap.id);this.dirtySpans.delete(gap.id);this.removed.add(gap.id);this.revision++;
      if(gap.start<begin)this.span({...gap,end:begin,status:'completed',endTiming:'native'});
      if(end<(gap.end??Infinity))this.span({...gap,id:gap.id+'/after/'+end,start:end,
        evidence:{...evidence(gap),quality:'inferred',startBoundary:'Uncovered interval after runtime observation'}});
    }
  }
  unavailable(id:string,at:number){
    this.agent({id,status:{type:'notLoaded'}},at);
    for(const s of this.spans.values())if(s.agentId===id&&s.end===null)this.span({...s,end:Math.max(s.start,at),status:'unknown',endTiming:'sampled',evidence:{...evidence(s),quality:'inferred',endBoundary:'Agent unavailable; completion unobserved'},metadata:{...s.metadata,gap:'Agent unavailable; completion was not observed'}});
    for(const t of this.turns.values())if(t.agentId===id&&t.end===null)this.put(this.turns,this.dirtyTurns,{...t,end:Math.max(t.start,at),status:'unknown'});
  }
  close(at:number,selectedOnly=false){
    this.at=Math.max(this.at,at);
    for(const s of this.spans.values())if(!selectedOnly||this.relevant(s.agentId))this.finish(s,at,'interrupted');
    for(const t of this.turns.values())if(t.end===null&&(!selectedOnly||this.relevant(t.agentId)))this.put(this.turns,this.dirtyTurns,{...t,end:Math.max(t.start,at),status:'interrupted'});
  }
  select(runId:string|null){this.runId=runId;}
  relevant(id:string){if(!this.runId)return false;const seen=new Set<string>();while(id&&!seen.has(id)){if(id===this.runId)return true;seen.add(id);id=this.agents.get(id)?.parentId||'';}return false;}
  prune(at:number){
    let bytes=[...this.spans.values()].reduce((n,s)=>n+JSON.stringify(s).length,0);
    const values=[...this.spans.values()].sort((a,b)=>Number(a.end===null)-Number(b.end===null)||a.start-b.start);
    for(const s of values)if((s.end!==null&&s.end<at-DAY)||this.spans.size>TRACE_LIMIT||bytes>6_000_000){bytes-=JSON.stringify(s).length;this.spans.delete(s.id);this.evicted.add(s.id);this.dirtySpans.delete(s.id);this.removed.add(s.id);this.dropped++;this.revision++;}
    // Do not repeatedly resurrect pruned items still present in the bounded transcript cache.
    while(this.evicted.size>32000)this.evicted.delete(this.evicted.values().next().value!);
    const usedTurns=new Set([...this.spans.values()].map(s=>s.turnId?turnKey(s.agentId,s.turnId):''));
    for(const [id,t] of this.turns)if(t.end!==null&&!usedTurns.has(id)&&t.end<at-DAY){this.turns.delete(id);this.dirtyTurns.delete(id);this.removedTurns.add(id);this.revision++;}
    const usedAgents=new Set([...this.spans.values()].map(s=>s.agentId));
    for(const a of this.agents.values())if(a.parentId)usedAgents.add(a.parentId);
    for(const [id,a] of this.agents)if(id!==this.runId&&!usedAgents.has(id)&&a.start<at-DAY){this.agents.delete(id);this.dirtyAgents.delete(id);this.removedAgents.add(id);this.revision++;}
    for(const [base,id] of this.continuations)if(!this.spans.has(id))this.continuations.delete(base);
  }
  snapshot(at:number,all=false):TraceSnapshot {this.prune(at);this.at=Math.max(at,this.at);return {version:2,runId:this.runId,at:this.at,revision:this.revision,agents:[...this.agents.values()].filter(a=>all||this.relevant(a.id)),turns:[...this.turns.values()].filter(t=>all||this.relevant(t.agentId)),spans:[...this.spans.values()].filter(s=>all||this.relevant(s.agentId)),dropped:this.dropped,modelCalls:[...this.spans.values()].filter(s=>this.relevant(s.agentId)&&s.metadata.modelRequest).length||null};}
  drain(at:number):TraceDelta|null {if(!this.dirtyAgents.size&&!this.dirtyTurns.size&&!this.dirtySpans.size&&!this.removed.size&&!this.removedAgents.size&&!this.removedTurns.size)return null;
    const delta={runId:this.runId,at,revision:this.revision,agents:[...this.dirtyAgents].flatMap(id=>this.relevant(id)&&this.agents.has(id)?[this.agents.get(id)!]:[]),turns:[...this.dirtyTurns].flatMap(id=>{const t=this.turns.get(id);return t&&this.relevant(t.agentId)?[t]:[];}),spans:[...this.dirtySpans].flatMap(id=>{const s=this.spans.get(id);return s&&this.relevant(s.agentId)?[s]:[];}),removed:[...this.removed],removedAgents:[...this.removedAgents],removedTurns:[...this.removedTurns],dropped:this.dropped,modelCalls:[...this.spans.values()].filter(s=>this.relevant(s.agentId)&&s.metadata.modelRequest).length||null};this.dirtyAgents.clear();this.dirtyTurns.clear();this.dirtySpans.clear();this.removed.clear();this.removedAgents.clear();this.removedTurns.clear();return delta;}
}
