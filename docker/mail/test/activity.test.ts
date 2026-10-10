import test from 'node:test';
import assert from 'node:assert/strict';
import {TraceJournal,TRACE_LIMIT} from '../src/web/execution-trace.js';
const thread={id:'main',status:{type:'active'},turns:[]};
const setup=()=>{const j=new TraceJournal();j.agent(thread,1000);j.select('main');j.ingest('turn/started',{threadId:'main',turn:{id:'t',status:'inProgress',items:[],startedAt:1}},1000);return j;};
const start=(j:TraceJournal,id:string,at:number,extra={})=>j.ingest('item/started',{threadId:'main',turnId:'t',startedAtMs:at,item:{id,type:'commandExecution',command:'cargo test',status:'inProgress',...extra}},at+5);
const finish=(j:TraceJournal,id:string,at:number,extra={})=>j.ingest('item/completed',{threadId:'main',turnId:'t',completedAtMs:at,item:{id,type:'commandExecution',command:'cargo test',status:'completed',...extra}},at+5);
test('native spans preserve overlap, exact identity/timestamps, duration and errors',()=>{
 const j=setup();start(j,'a',1100);start(j,'b',1200);finish(j,'a',1400,{exitCode:1,aggregatedOutput:'failure',durationMs:300});finish(j,'b',1600,{exitCode:0,durationMs:400});
 const s=j.snapshot(2000).spans;assert.equal(s.length,2);assert.deepEqual(s.map(x=>[x.start,x.end]),[[1100,1400],[1200,1600]]);assert.equal(s[0].status,'error');assert.equal(s[0].metadata.output,'failure');assert.equal(s[0].timing,'native');assert.equal(s[0].durationMs,300);assert.equal(j.snapshot(2000).modelCalls,null);
 const rev=j.revision;finish(j,'b',1600,{exitCode:0,durationMs:400});assert.equal(j.revision,rev);
});
test('finish before start reconciles without reopening; missing timing is not fabricated',()=>{
 const j=setup();finish(j,'a',1400);let s=j.snapshot(2000).spans[0];assert.equal(s.timing,'unavailable');start(j,'a',1100);s=j.snapshot(2000).spans[0];assert.deepEqual([s.start,s.end,s.status,s.timing],[1100,1400,'completed','native']);
 j.reconcile({id:'main',turns:[{id:'old',status:'completed',items:[{id:'oldtool',type:'commandExecution',command:'true',status:'completed',durationMs:600}]}]},3000);
 const old=j.snapshot(3000).spans.find(s=>s.id.endsWith('oldtool'))!;assert.equal(old.start,old.end);assert.equal(old.timing,'unavailable');assert.equal(old.durationMs,600);
});
test('reasoning output is an observation point, not an open inference call',()=>{
 const j=setup();j.ingest('item/started',{threadId:'main',turnId:'t',startedAtMs:1100,item:{id:'reason',type:'reasoning',summary:[]}},1100);
 j.reconcile({id:'main',turns:[{id:'t',status:'inProgress',items:[{id:'reason',type:'reasoning',summary:['Check parser invariants']}]}]},1200);
 const span=j.snapshot(1300).spans[0];assert.equal(span.end,span.start);assert.equal(span.evidence?.shape,'point');assert.equal(span.label,'Check parser invariants');assert.equal(span.kind,'reasoningOutput');
});
test('turn end closes incomplete work and retains error context; late turn start cannot reopen',()=>{
 const j=setup();start(j,'a',1100);j.ingest('turn/completed',{threadId:'main',turn:{id:'t',status:'failed',items:[],completedAt:2,error:{message:'Provider lost'}}},2000);j.ingest('turn/started',{threadId:'main',turn:{id:'t',status:'inProgress',items:[]}},2100);
 assert(j.snapshot(2200).spans.every(s=>s.end!==null));assert.equal(j.snapshot(2200).turns[0].status,'failed');assert(j.snapshot(2200).spans.some(s=>s.label==='Provider lost'));
});
test('spawn references create immediate child rows and waiting relationships without resuming',()=>{
 const j=setup();start(j,'spawn',1100,{type:'collabAgentToolCall',tool:'spawnAgent',receiverThreadIds:['child'],prompt:'Review parser'});
 assert.equal(j.snapshot(1200).agents.find(a=>a.id==='child')?.parentId,'main');
 start(j,'wait',1300,{type:'collabAgentToolCall',tool:'wait',receiverThreadIds:['child']});assert.equal(j.snapshot(1500).spans.at(-1)?.kind,'agentWait');
 j.agent({id:'child',parentThreadId:'main',agentNickname:'Atlas'},1600);assert.equal(j.snapshot(1600).agents[1].name,'Atlas');
});
test('sampled background processes overlap commands and stop as unknown when they disappear',()=>{
 const j=setup();start(j,'a',1100,{processId:'p'});const t={id:'main',turns:[{id:'t',status:'inProgress',items:[]}]};j.reconcile(t,1200,[],[{processId:'p',itemId:'a',command:'npm run dev'}]);
 let s=j.snapshot(1300).spans.find(s=>s.kind==='backgroundCommand')!;assert.equal(s.timing,'sampled');assert(s.parentSpanId?.endsWith('/item/a'));
 j.reconcile(t,1500,[],[]);s=j.snapshot(1600).spans.find(s=>s.kind==='backgroundCommand')!;assert.equal(s.end,1500);assert.equal(s.status,'unknown');assert(!s.metadata.toolCall);
});
test('crash recovery closes open spans at last save and creates a separate continuation',()=>{
 const j=setup();start(j,'a',1100);const restored=new TraceJournal(JSON.parse(JSON.stringify(j.snapshot(2000,true))));
 restored.reconcile({id:'main',turns:[{id:'t',status:'inProgress',items:[{id:'a',type:'commandExecution',command:'cargo test',status:'inProgress'}]}]},4000);
 const s=restored.snapshot(4500).spans.filter(s=>s.kind==='shellCommand');assert.equal(s.length,2);assert.equal(s[0].end,2000);assert.equal(s[1].start,4000);assert.equal(s[1].end,null);assert.equal(s[0].metadata.operationId,s[1].metadata.operationId);
});
test('bounded retention emits removals and preserves labelled legacy history',()=>{
 const j=setup();for(let i=0;i<TRACE_LIMIT+10;i++)finish(j,String(i),1200+i,{durationMs:1});const snapshot=j.snapshot(12000);assert(snapshot.spans.length>0&&snapshot.spans.length<=TRACE_LIMIT);assert(snapshot.spans.reduce((n,s)=>n+JSON.stringify(s).length,0)<=6_000_000);assert.equal(snapshot.dropped,TRACE_LIMIT+10-snapshot.spans.length);assert.equal(j.drain(12000)?.removed.length,snapshot.dropped);assert.equal(j.drain(12000),null);
 const legacy=new TraceJournal({version:1,at:2000,rows:[{id:'main',parentId:null,name:'Codex',task:'',observedAt:2000,spans:[{id:'legacy',kind:'model',label:'Model working',start:1000,end:null,details:[]}]}]});legacy.select('main');assert.equal(legacy.snapshot(3000).spans[0].timing,'legacy');assert.equal(legacy.snapshot(90000000).spans.length,0);
});
test('passive failed-item refresh preserves exact native completion',()=>{
 const j=setup();start(j,'a',1100);finish(j,'a',1400,{status:'failed',exitCode:1,durationMs:300});
 j.reconcile({id:'main',turns:[{id:'t',status:'completed',items:[{id:'a',type:'commandExecution',command:'cargo test',status:'failed',exitCode:1,durationMs:300}]}]},4000);
 const s=j.snapshot(4000).spans[0];assert.deepEqual([s.start,s.end,s.timing,s.endTiming,s.status],[1100,1400,'native','native','error']);
});
test('hooks and user requests have identity and close without affecting call counts',()=>{
 const j=setup();start(j,'a',1100);
 const t={id:'main',turns:[{id:'t',status:'inProgress',items:[]}]};
 j.reconcile(t,1200,[{id:'req',method:'item/tool/requestUserInput',params:{threadId:'main',turnId:'t',itemId:'a',questions:[{question:'Which file?'}]}}]);
 let request=j.snapshot(1300).spans.find(s=>s.kind==='userInput')!;assert(request.parentSpanId?.endsWith('/item/a'));assert.equal(request.end,null);
 j.reconcile(t,1400,[]);request=j.snapshot(1400).spans.find(s=>s.kind==='userInput')!;assert.equal(request.end,1400);
 j.ingest('hook/started',{threadId:'main',turnId:'t',run:{id:'hook',eventName:'Stop',startedAt:1,status:'running'}},1400);
 j.ingest('hook/completed',{threadId:'main',turnId:'t',run:{id:'hook',eventName:'Stop',startedAt:1,completedAt:1,durationMs:100,status:'blocked',entries:['Mailbox pending']}},1510);
 const hook=j.snapshot(1600).spans.find(s=>s.kind==='hook')!;assert.equal(hook.status,'completed');assert.equal(hook.category,'tool');assert.equal(hook.durationMs,100);assert.equal(hook.start,1000);assert.equal(hook.end,1100);assert.equal(hook.evidence?.quality,'inferred');assert(!hook.metadata.toolCall);
 j.close(2000);assert(j.snapshot(2100).spans.every(s=>s.end!==null));assert(j.snapshot(2100).turns.every(t=>t.end!==null));
});
test('deltas are idempotent upserts, retain zero-duration items, and scope agents to one run',()=>{
 const j=setup();finish(j,'a',1100,{durationMs:0});j.agent({id:'unrelated',parentThreadId:null},1200);j.ingest('item/completed',{threadId:'unrelated',turnId:'other',item:{id:'secret',type:'userMessage',content:[]}},1200);
 const d=j.drain(1300)!;assert.equal(d.spans.length,1);assert.equal(d.spans[0].start,d.spans[0].end);assert(!d.agents.some(a=>a.id==='unrelated'));assert.equal(j.drain(1400),null);
 start(j,'long',1500);finish(j,'long',1700,{aggregatedOutput:'x'.repeat(100000)});assert(j.snapshot(1800).spans.at(-1)!.metadata.output.length<=6000);
 j.unavailable('main',1900);assert(j.snapshot(2000).spans.every(s=>s.end!==null));
});

test('child events preceding ancestry are replayed once the parent becomes known',()=>{
 const j=setup();j.drain(1000);
 j.ingest('item/completed',{threadId:'child',turnId:'ct',completedAtMs:1300,item:{id:'a',type:'commandExecution',command:'true',durationMs:100}},1400);
 assert.equal(j.drain(1500)!.spans.length,0);
 j.agent({id:'child',parentThreadId:'main',agentNickname:'Atlas'},1600);
 assert.equal(j.drain(1700)!.spans[0].agentId,'child');
});
test('lost agents stop growing and recovery records an explicit observation gap',()=>{
 const j=setup();start(j,'a',1100);j.unavailable('main',1400);
 assert.equal(j.snapshot(1500).turns[0].status,'unknown');
 j.reconcile({id:'main',status:{type:'active'},turns:[{id:'t',status:'inProgress',items:[{id:'a',type:'commandExecution',command:'cargo test',status:'inProgress'}]}]},1800);
 const spans=j.snapshot(1900).spans;assert.equal(spans.length,2);assert.equal(spans[0].end,1400);assert.equal(spans[1].start,1800);assert.equal(spans[1].end,null);
});

test('switching conversations closes the previous run without closing new work',()=>{
 const j=setup();start(j,'a',1100);
 j.ingest('turn/started',{threadId:'new',turn:{id:'nt',status:'inProgress',items:[]}},1200);
 j.ingest('item/started',{threadId:'new',turnId:'nt',startedAtMs:1200,item:{id:'b',type:'commandExecution',command:'true',status:'inProgress'}},1200);
 j.close(1300,true);assert.equal(j.snapshot(1400).spans[0].status,'interrupted');j.select('new');assert.equal(j.snapshot(1400).spans[0].end,null);assert.equal(j.snapshot(1400).turns[0].end,null);
});
