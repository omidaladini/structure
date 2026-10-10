import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
import {TraceJournal,type TraceSpan,type TraceTurn} from '../src/web/execution-trace.js';
import {accountTurn,evidence,executionState,isPoint,normalizeSpan,displayCategory,timingDuration} from '../src/web/trace-semantics.js';
import {ModelPhases,type ModelSignal} from '../src/web/runtime-model.js';
import {semanticMarks,StableLanes,density} from '../web/trace-layout.js';
const span=(id:string,start:number,end:number|null,extra:Partial<TraceSpan>={}):TraceSpan=>({id,agentId:'a',turnId:'t',parentSpanId:null,start,end,category:'tool',kind:'shellCommand',label:id,status:end===null?'running':'completed',timing:'native',endTiming:end===null?undefined:'native',relatedAgentIds:[],metadata:{toolCall:true},...extra});
const turn:TraceTurn={id:'a/turn/t',agentId:'a',nativeId:'t',start:0,end:60000,status:'completed',timing:'native',endTiming:'native'};
const signal=(id:string,at:number,kind:ModelSignal['kind'],extra:Partial<ModelSignal>={}):ModelSignal=>({id:'runtime/p/'+id,agentId:'a',turnId:'t',processId:'p',at,kind,...extra});
test('evidence separates measured, inferred, point and open; unknown duration is never 0ms',()=>{
 assert.equal(evidence(span('measured',0,100)).quality,'measured');
 assert.equal(evidence(span('observed',0,100,{timing:'observed'})).quality,'inferred');
 assert.equal(timingDuration(span('unknown',100,100,{timing:'unavailable'}),200),null);
 assert.equal(evidence(span('open',100,null)).shape,'span');assert.equal(timingDuration(span('open',100,null),250),150);
 const reasoning=normalizeSpan(span('reason',100,101,{kind:'reasoningOutput',category:'llm'}));assert(isPoint(reasoning));assert.equal(reasoning.end,100);assert.equal(timingDuration(reasoning,250),null);
});
test('no first output token timestamp means unknown request state, not continuous generation',()=>{
 const spans=new Map<string,TraceSpan>(),phases=new ModelPhases(s=>spans.set(s.id,s));
 phases.accept(signal('1',100,'prepare'));phases.accept(signal('2',111,'request'));
 let s=spans.get('runtime/p/2')!;assert.equal(s.end,null);assert.equal(executionState(s),'requestInFlight');assert.equal(displayCategory(s),'waiting');
 phases.accept(signal('3',50111,'boundary'));s=spans.get(s.id)!;assert.equal(s.end,50111);assert.equal(evidence(s).quality,'inferred');assert.equal(s.evidence?.correlation,'inferred');assert(![...spans.values()].some(s=>executionState(s)==='generating'));
});
test('late completion and out-of-order runtime signals correct stable identities; duplicate replay is inert',()=>{
 const spans=new Map<string,TraceSpan>(),phases=new ModelPhases(s=>spans.set(s.id,s),id=>spans.delete(id));
 const events=[signal('1',100,'prepare'),signal('2',111,'request'),signal('3',500,'output',{itemId:'x',itemType:'custom_tool_call'}),signal('4',800,'done',{itemId:'x',itemType:'custom_tool_call'}),signal('5',900,'boundary')];
 for(const i of [0,1,3,4,2])phases.accept(events[i]);
 const output=spans.get('runtime/p/3')!;assert.equal(output.start,500);assert.equal(output.end,800);assert.equal(output.evidence?.quality,'measured');assert.equal(executionState(output),'unknownModel');
 assert(![...spans.values()].some(s=>s.kind==='modelOutputEvent'));const before=JSON.stringify([...spans]);phases.accept(events[2]);assert.equal(JSON.stringify([...spans]),before);
});
test('same turn identifiers in separate processes never close one another',()=>{
 const spans=new Map<string,TraceSpan>(),phases=new ModelPhases(s=>spans.set(s.id,s));phases.accept(signal('1',100,'request'));phases.accept(signal('2',120,'boundary',{processId:'other'}));assert.equal(spans.get('runtime/p/1')?.end,null);
});
test('wall-clock unions and cumulative durations do not silently double count concurrent operations',()=>{
 const spans=[span('a',0,30000),span('b',10000,40000),span('wait',20000,50000,{kind:'modelWait',category:'llm',metadata:{modelRequestId:'r'}}),span('reason',30000,30000,{category:'llm',kind:'reasoningOutput'})];
 const a=accountTurn(turn,spans,60000);assert.equal(a.categories.Tools.cumulativeMs,60000);assert.equal(a.categories.Tools.coverageMs,40000);assert.equal(a.categories['Request state unknown'].coverageMs,30000);assert.equal(a.coveredMs,50000);assert.equal(a.unattributedMs,10000);assert.equal(a.overlapMs,30000);assert.equal(a.peakConcurrency,3);assert.equal(a.pointEvents,1);
 const inventory=span('inventory',5000,20000,{kind:'backgroundCommand',parentSpanId:'a'});const b=accountTurn(turn,[spans[0],inventory],60000);assert.equal(b.peakConcurrency,1);assert.equal(b.categories.Tools.cumulativeMs,30000);
});
test('timing categories stay distinct through aggregation; minimap retains waits and gaps',()=>{
 const spans=[span('a',0,1,{kind:'modelWait',category:'llm'}),span('b',2,3,{kind:'responseOutput',category:'llm',metadata:{firstOutputObservedAt:2}}),span('c',4,5,{kind:'modelWait',category:'llm'})];
 const marks=semanticMarks(spans,new StableLanes().assign(spans),{start:0,end:1000},100,1000);assert.equal(marks.length,2);assert.deepEqual(marks.find(m=>m.category==='waiting')?.intervals,[{start:0,end:1},{start:4,end:5}]);
 const d=density(spans,{start:0,end:1000},1000,1000);assert.equal(d.counts[1],0);assert.equal(d.states.waiting?.[0],1);assert.equal(d.states.llm?.[2],1);
});
test('native late completion fixes inferred end and reports clock inversions',()=>{
 const j=new TraceJournal();j.select('a');j.ingest('item/started',{threadId:'a',turnId:'t',startedAtMs:100,item:{id:'x',type:'commandExecution',status:'inProgress'}},110);
 j.ingest('turn/completed',{threadId:'a',turn:{id:'t',status:'completed',items:[]}},900);
 assert.equal([...j.spans.values()][0].evidence?.quality,'inferred');
 j.ingest('item/completed',{threadId:'a',turnId:'t',completedAtMs:600,item:{id:'x',type:'commandExecution',status:'completed'}},1000);
 const s=[...j.spans.values()][0];assert.equal(s.end,600);assert.equal(s.status,'completed');assert.equal(s.evidence?.quality,'measured');
});
test('output receipt observations do not claim provider first-token or continuous reasoning time',()=>{
 const j=new TraceJournal();j.select('a');j.ingest('item/started',{threadId:'a',turnId:'t',startedAtMs:100,item:{id:'x',type:'agentMessage',text:''}},110);
 assert.equal(executionState([...j.spans.values()][0]),'unknownModel');
 j.ingest('item/agentMessage/delta',{threadId:'a',turnId:'t',itemId:'x',delta:'hi'},150);
 let s=[...j.spans.values()][0];assert.equal(executionState(s),'generating');assert.equal(s.start,150);assert.equal(s.evidence?.quality,'inferred');assert.equal(s.metadata.firstOutputObservedAt,150);
 j.ingest('item/completed',{threadId:'a',turnId:'t',completedAtMs:190,item:{id:'x',type:'agentMessage',text:'hi'}},200);s=[...j.spans.values()][0];assert.equal(s.end,200);assert.equal(s.metadata.lifecycleStartedAt,100);
});
test('duplicate runtime/native output is linked by real item identity in either arrival order; clock discrepancies are explicit',()=>{
 for(const reverse of [true,false]){const j=new TraceJournal();j.select('a');const native=()=>j.ingest('item/started',{threadId:'a',turnId:'t',startedAtMs:100,item:{id:'r',type:'reasoning',summary:[]}},100);
 const runtime=()=>j.recordModelSpan(span('runtime/p/1',2100,2100,{category:'llm',kind:'modelReasoning',metadata:{runtimeItemId:'r',modelRequestId:'attempt',source:'Codex runtime log'}}));
 reverse?(runtime(),native()):(native(),runtime());const r=j.spans.get('runtime/p/1')!;assert.equal(r.metadata.duplicateOf,'a/turn/t/item/r');assert.equal(r.metadata.clockOffsetMs,2000);assert(r.evidence?.notes.some(n=>n.includes('differ')));}
});
test('real sample workspace regression preserves the 19s tool / 21s request overlap and 62ms hook uncertainty',()=>{
 const fixture=JSON.parse(readFileSync(new URL('./fixtures/trace-timing-regression.json',import.meta.url),'utf8'));
 const spans=new Map<string,TraceSpan>(),phases=new ModelPhases(s=>spans.set(s.id,s));for(const event of fixture.events)phases.accept(event);
 const output=[...spans.values()].find(s=>s.kind==='modelToolCall'&&s.start===1000000)!;assert(output);assert(Math.abs(output.end!-output.start-43132.6802)<1);
 const request=[...spans.values()].find(s=>s.id==='runtime/fixture/965048')!;assert(Math.abs(request.end!-request.start-20929.15)<1);assert.equal(executionState(request),'requestInFlight');
 const command=fixture.spans.find((s:any)=>s.kind==='shellCommand'&&s.durationMs===19278);assert(command);assert(command.start<request.start&&command.end>request.start);assert(Math.abs(Math.min(command.end,request.end!)-request.start-18244.44)<1);
 const hook=normalizeSpan(span('hook',0,1000,{kind:'hook',durationMs:62}));assert.equal(hook.end,62);assert.equal(evidence(hook).quality,'inferred');assert.equal(evidence(hook).resolutionMs,1000);
 assert([...spans.values()].filter(s=>s.kind==='modelReasoning').every(isPoint));
});

test('clock inversions remain unavailable instead of becoming fabricated 0ms measurements',()=>{
 const j=new TraceJournal();j.select('a');j.ingest('item/started',{threadId:'a',turnId:'t',startedAtMs:1000,item:{id:'x',type:'commandExecution'}},1000);
 j.ingest('item/completed',{threadId:'a',turnId:'t',completedAtMs:900,item:{id:'x',type:'commandExecution'}},1010);
 const s=[...j.spans.values()][0];assert.equal(s.evidence?.quality,'unavailable');assert.equal(s.metadata.reversedEnd,900);assert.equal(timingDuration(s,2000),null);
});

test('a delta preceding item start retains its first receipt boundary without inventing earlier generation',()=>{
 const j=new TraceJournal();j.select('a');j.ingest('item/agentMessage/delta',{threadId:'a',turnId:'t',itemId:'x',delta:'hello'},150);
 j.ingest('item/started',{threadId:'a',turnId:'t',startedAtMs:100,item:{id:'x',type:'agentMessage',text:''}},200);
 let s=[...j.spans.values()][0];assert.equal(s.start,150);assert.equal(executionState(s),'generating');assert.equal(s.metadata.nativeStartedAtMs,100);assert.equal(s.end,null);
 j.ingest('item/completed',{threadId:'a',turnId:'t',completedAtMs:250,item:{id:'x',type:'agentMessage',text:'hello'}},260);s=[...j.spans.values()][0];assert.equal(s.end,260);assert.equal(s.evidence?.quality,'inferred');
});
