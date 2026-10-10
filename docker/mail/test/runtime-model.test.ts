import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {modelSignal,ModelPhases,RuntimeModelReader} from '../src/web/runtime-model.js';
import {TraceJournal,type TraceSpan} from '../src/web/execution-trace.js';
const scope='session_loop{thread_id=a}:turn{turn.id=t}:try_run_sampling_request{turn_id=t model="test"}';
const row=(id:number,at:number,target:string,body:string)=>({id,ts:Math.floor(at/1000),ts_nanos:(at%1000)*1e6,target,thread_id:'a',process_uuid:'p',feedback_log_body:body});
const entries=[
 row(1,1000,'feedback_tags',scope+': model="test" tags_json={}'),
 row(2,1010,'feedback_tags',scope+':model_client.stream_responses_websocket{websocket.warmup=false}: endpoint="private" auth_header="SECRET"'),
 row(3,2000,'codex_core::stream_events_utils',scope+': Output item item_type="reasoning" item_id="r"'),
 row(4,2001,'codex_core::stream_events_utils',scope+':receiving_stream:handle_responses{from="output_item_done"}:handle_output_item_done: Output item item_type="reasoning" item_id="r"'),
 row(5,2200,'codex_core::stream_events_utils',scope+': Output item item_type="custom_tool_call" item_id="tool"'),
 row(6,10200,'codex_core::stream_events_utils',scope+':receiving_stream:handle_responses{from="output_item_done"}:handle_output_item_done: ToolCall: functions.exec SECRET_CODE'),
 row(7,10400,'codex_core::session::turn',scope+': total_usage_tokens=10 model_needs_follow_up=true'),
];
test('runtime parsing only exports lifecycle metadata and excludes warmup/untrusted tool arguments',()=>{
 assert.equal(modelSignal(entries[0])?.kind,'prepare');assert.equal(modelSignal(entries[1])?.kind,'request');assert.equal(modelSignal(entries[4])?.itemType,'custom_tool_call');assert.equal(modelSignal(entries[5])?.kind,'done');
 assert(!JSON.stringify(entries.map(modelSignal)).includes('SECRET'));assert(!JSON.stringify(entries.map(modelSignal)).includes('private'));
 assert.equal(modelSignal({...entries[1],feedback_log_body:entries[1].feedback_log_body.replace('warmup=false','warmup=true')}),null);
 assert.equal(modelSignal({...entries[5],feedback_log_body:scope+': ToolCall: fake from="output_item_done"'}),null);
});
test('model waits and streamed tool arguments occupy their actual intervals; tool execution is separate',()=>{
 const spans=new Map<string,TraceSpan>();const phases=new ModelPhases(s=>spans.set(s.id,s));for(const r of entries)phases.accept(modelSignal(r)!);
 const s=[...spans.values()];assert.deepEqual(s.map(x=>[x.kind,x.start,x.end]),[['modelPreparation',1000,1010],['modelWait',1010,2000],['modelReasoning',2000,2000],['modelWait',2001,2200],['modelToolCall',2200,10200],['modelWait',10200,10400]]);
 assert.equal(s.filter(s=>s.metadata.modelRequest).length,1);assert(s.every(s=>s.end!==null));
});
test('runtime model backfill only removes covered unknown intervals and is repeatable',async()=>{
 const home=await mkdtemp(join(tmpdir(),'model-log-'));const file=join(home,'logs_2.sqlite');const db=new DatabaseSync(file);
 db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,ts INTEGER,ts_nanos INTEGER,target TEXT,thread_id TEXT,process_uuid TEXT,feedback_log_body TEXT)');
 const put=db.prepare('INSERT INTO logs VALUES(?,?,?,?,?,?,?)');for(const r of entries)put.run(...Object.values(r));db.close();
 const j=new TraceJournal();j.select('a');j.agent({id:'a'},500);j.ingest('turn/started',{threadId:'a',turn:{id:'t',status:'inProgress',items:[]}},500);
 j.reconcile({id:'a',turns:[{id:'t',status:'inProgress',items:[]}]},500);j.ingest('turn/completed',{threadId:'a',turn:{id:'t',status:'completed',items:[],completedAt:12}},12000);
 const reader=new RuntimeModelReader(home,j);
 try{
  reader.poll(13000);const trace=j.snapshot(13000);assert.equal(trace.modelCalls,1);
  const gaps=trace.spans.filter(s=>s.kind==='runtimeWait').sort((a,b)=>a.start-b.start);assert.deepEqual(gaps.map(s=>[s.start,s.end]),[[500,1000],[2000,2001],[10400,12000]]);
  assert(trace.spans.some(s=>s.kind==='modelToolCall'&&s.end===10200));assert(!trace.spans.some(s=>s.kind==='toolDispatch'));const revision=j.revision;reader.poll(14000);assert.equal(j.revision,revision);
 }finally{reader.close();await rm(home,{recursive:true,force:true});}
});
test('unavailable telemetry never creates a database or fabricates model activity',async()=>{
 const home=await mkdtemp(join(tmpdir(),'model-missing-')),j=new TraceJournal();j.agent({id:'a'},1000);j.select('a');const reader=new RuntimeModelReader(home,j);
 try{reader.poll(2000);assert.equal(j.snapshot(2000).modelCalls,null);await assert.rejects(stat(join(home,'logs_2.sqlite')));}finally{reader.close();await rm(home,{recursive:true,force:true});}
});
