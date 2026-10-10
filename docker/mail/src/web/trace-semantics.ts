import type {TraceSpan,TraceTurn,Category} from './execution-trace.js';
export type ExecutionState='preparingRequest'|'requestInFlight'|'waitingForOutput'|'generating'|'generatingToolCall'|'reasoningOutput'|'unknownModel'|'tool'|'hook'|'agent'|'user'|'waiting'|'error'|'unknown';
export type TimingEvidence={
  shape:'span'|'point';quality:'measured'|'inferred'|'unavailable';source:string;
  clock:string;resolutionMs:number;startBoundary:string;endBoundary?:string;
  correlation:'exact'|'inferred'|'unknown';notes:string[];
};
// Also normalizes retained v2 journals and older running engines. Absence of
// evidence never upgrades historical observations into measured execution.
export function executionState(s:TraceSpan):ExecutionState {
  if(s.executionState)return s.executionState;
  if(s.kind==='modelPreparation')return 'preparingRequest';
  if(s.kind==='modelWait')return 'requestInFlight';
  if(s.kind==='modelToolCall')return s.metadata.firstOutputObservedAt!==undefined?'generatingToolCall':'unknownModel';
  if(['modelReasoning','reasoningOutput'].includes(s.kind))return 'reasoningOutput';
  if(['modelResponse','responseOutput','planOutput'].includes(s.kind))return s.metadata.firstOutputObservedAt!==undefined?'generating':'unknownModel';
  if(s.kind==='hook')return 'hook';
  return s.category==='llm'?'unknownModel':s.category;
}
export function evidence(s:TraceSpan):TimingEvidence {
  if(s.evidence)return s.evidence;
  const unavailable=s.timing==='unavailable',point=unavailable||s.end===s.start||['reasoningOutput','modelReasoning','message','agentNotification','error'].includes(s.kind);
  const runtime=s.metadata.source==='Codex runtime log';
  return {shape:point?'point':'span',quality:unavailable?'unavailable':s.timing==='native'&&s.endTiming==='native'&&!runtime&&s.kind!=='hook'?'measured':'inferred',source:runtime?'Codex runtime log':s.timing==='native'?'Codex app-server':'Structure observation',clock:s.timing==='native'?'container wall clock':'Structure wall clock',resolutionMs:s.kind==='hook'?1000:1,startBoundary:s.timing==='native'?'Native lifecycle start':'First observed',endBoundary:s.end===null?undefined:s.endTiming==='native'?'Native lifecycle completion':'Last observed / reconstructed',correlation:runtime?'inferred':'unknown',notes:[...(runtime?['Request grouping reconstructed from ordered runtime markers; not a provider request ID.']:[]),...(point?['Event timestamp; no execution duration established.']:[]),...(s.metadata.gap?[s.metadata.gap]:[])]};
}
export const isPoint=(s:TraceSpan)=>evidence(s).shape==='point';
export function displayCategory(s:TraceSpan):Category {
  const state=executionState(s);
  if(['requestInFlight','waitingForOutput','preparingRequest','waiting'].includes(state))return 'waiting';
  if(state==='unknownModel'||state==='unknown')return 'unknown';
  if(['generating','generatingToolCall','reasoningOutput'].includes(state))return 'llm';
  return state==='hook'?'tool':state as Category;
}
export const stateLabels:Record<ExecutionState,string>={preparingRequest:'Preparing request',requestInFlight:'Model request in flight',waitingForOutput:'Waiting for model output',generating:'Observed output stream',generatingToolCall:'Tool-call output',reasoningOutput:'Reasoning output event',unknownModel:'Unknown model activity',tool:'Tool execution',hook:'Hook execution',agent:'Agent activity',user:'User input',waiting:'Waiting',error:'Error',unknown:'Unattributed'};
export function timingDuration(s:TraceSpan,now:number):number|null {return isPoint(s)?null:Math.max(0,(s.end??now)-s.start);}
export type AccountingBucket={cumulativeMs:number;coverageMs:number;measuredCoverageMs:number;inferredCoverageMs:number;reportedDurationMs:number;operations:number;pointEvents:number};
export type TurnAccounting={wallMs:number;coveredMs:number;unattributedMs:number;overlapMs:number;peakConcurrency:number;categories:Record<string,AccountingBucket>;partial:boolean;pointEvents:number;uncertainCorrelation:boolean};
type Interval={start:number;end:number;id:string};
const union=(items:Interval[])=>{let end=-Infinity,total=0;for(const s of [...items].sort((a,b)=>a.start-b.start||a.end-b.end)){total+=Math.max(0,s.end-Math.max(end,s.start));end=Math.max(end,s.end);}return total;};
export function accountTurn(turn:TraceTurn,spans:TraceSpan[],now:number):TurnAccounting {
  const start=turn.start,end=Math.max(start,turn.end??now),groups=new Map<string,{all:Interval[];measured:Interval[];inferred:Interval[];reported:number;operations:number;points:number}>(),all:Interval[]=[],events:[number,number][]=[];
  let partial=turn.timing!=='native'||turn.endTiming!=='native',pointEvents=0,uncertainCorrelation=false;
  const add=(key:string,s:TraceSpan,interval:Interval|null)=>{let g=groups.get(key);if(!g){g={all:[],measured:[],inferred:[],reported:0,operations:0,points:0};groups.set(key,g);}g.operations++;if(isPoint(s))g.points++;if(s.durationMs!==undefined)g.reported+=s.durationMs;if(interval){const observation=key==='Model requests (observed)'?{...interval,id:s.metadata.modelRequestId}:interval;g.all.push(observation);(evidence(s).quality==='measured'?g.measured:g.inferred).push(interval);}};
  for(const s of spans){if(s.agentId!==turn.agentId||s.turnId!==turn.nativeId||s.metadata.duplicateOf)continue;const ev=evidence(s),state=executionState(s);if(ev.quality!=='measured'||s.metadata.gap)partial=true;if(ev.correlation!=='exact')uncertainCorrelation=true;
    const a=Math.max(start,s.start),b=Math.min(end,s.end??now),interval=!isPoint(s)&&b>a?{start:a,end:b,id:s.metadata.operationId||(s.kind==='backgroundCommand'?s.parentSpanId:null)||s.id}:null;
    if(isPoint(s))pointEvents++;
    const key=state==='preparingRequest'?'Preparation':state==='requestInFlight'?'Request state unknown':state==='waitingForOutput'?'Waiting for output':['generating','generatingToolCall'].includes(state)?'Output lifecycle':state==='reasoningOutput'?'Reasoning events':state==='hook'?'Hooks':s.category==='tool'?'Tools':state==='unknownModel'?'Output lifecycle (state unknown)':state==='unknown'?'Unattributed':stateLabels[state];
    add(key,s,interval);
    if(s.metadata.modelRequestId&&state!=='preparingRequest')add('Model requests (observed)',s,interval);
    if(interval&&key!=='Unattributed'){all.push(interval);}
  }
  const operations=new Map<string,Interval[]>();for(const interval of all){if(!operations.has(interval.id))operations.set(interval.id,[]);operations.get(interval.id)!.push(interval);}
  for(const intervals of operations.values()){let a=-Infinity,b=-Infinity;for(const i of intervals.sort((x,y)=>x.start-y.start)){if(i.start>b){if(b>a)events.push([a,1],[b,-1]);a=i.start;b=i.end;}else b=Math.max(b,i.end);}if(b>a)events.push([a,1],[b,-1]);}
  let active=0,peakConcurrency=0,overlapMs=0,last=start;for(const [at,delta] of events.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){if(active>1)overlapMs+=at-last;active+=delta;peakConcurrency=Math.max(peakConcurrency,active);last=at;}
  const categories:Record<string,AccountingBucket>={};for(const [key,g] of groups){const byOperation=new Map<string,Interval[]>();for(const i of g.all){if(!byOperation.has(i.id))byOperation.set(i.id,[]);byOperation.get(i.id)!.push(i);}categories[key]={cumulativeMs:[...byOperation.values()].reduce((n,items)=>n+union(items),0),coverageMs:union(g.all),measuredCoverageMs:union(g.measured),inferredCoverageMs:union(g.inferred),reportedDurationMs:g.reported,operations:g.operations,pointEvents:g.points};}
  const coveredMs=union(all);return {wallMs:end-start,coveredMs,unattributedMs:Math.max(0,end-start-coveredMs),overlapMs,peakConcurrency,categories,partial,pointEvents,uncertainCorrelation};
}

export function normalizeSpan(s:TraceSpan):TraceSpan {
  if(s.evidence&&s.executionState)return s;
  const ev=evidence(s),state=executionState(s);let result={...s,evidence:ev,executionState:state,category:displayCategory(s)};
  if(ev.shape==='point')result.end=s.start;
  if(s.kind==='hook'&&s.end!==null&&s.durationMs!==undefined&&!s.evidence){result={...result,end:s.start+s.durationMs,evidence:{...ev,shape:'span',quality:'inferred',endBoundary:'Start plus reported duration; placement uncertain within one second',notes:[...ev.notes,'Native hook clock has second precision. Reported duration is separate.']},metadata:{...s.metadata,nativeStartedAtMs:s.start,nativeCompletedAtMs:s.end}};}
  return result;
}
