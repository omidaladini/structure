// Genuine native child agents and tools; all inference is served locally.
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const root='/tmp/structure-native-trace';await mkdir(root,{recursive:true});
await writeFile(root+'/config.toml','model="test-model"\nmodel_provider="mock"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n');
let rootStep=0,count=0;const childSteps=new Set();
function reply(res,items,n){const response={id:'response_'+n,object:'response',status:'completed',output:items,usage:{input_tokens:10,output_tokens:10,total_tokens:20}};res.setHeader('content-type','text/event-stream');const emit=e=>res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);emit({type:'response.created',response:{...response,status:'in_progress',output:[]}});items.forEach((item,i)=>{emit({type:'response.output_item.added',output_index:i,item});emit({type:'response.output_item.done',output_index:i,item});});emit({type:'response.completed',response});res.end();}
const server=http.createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;const p=JSON.parse(raw),n=++count;
 const input=(p.input||[]).filter(i=>i.role==='user').map(i=>JSON.stringify(i.content)).join('\n');
 const tools=(p.tools||[]).flatMap(t=>t.type==='namespace'?t.tools.map(v=>({...v,namespace:t.name})):[t]);
 const call=(name,args,index=0)=>{const t=tools.find(t=>t.name===name);assert(t,'Missing '+name);return {type:'function_call',id:'fc_'+n+'_'+index,call_id:'call_'+n+'_'+index,name,namespace:t.namespace,arguments:JSON.stringify(args),status:'completed'};};
 const output=text=>({type:'message',id:'message_'+n,role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]});
 if(input.includes('TRACE_PARENT')){
  if(rootStep++===0)return reply(res,[call('spawn_agent',{message:'TRACE_CHILD_A: inspect the failing fixture'},0),call('spawn_agent',{message:'TRACE_CHILD_B: inspect the successful fixture'},1)],n);
  if(rootStep===2){const outputs=(p.input||[]).filter(i=>i.type==='function_call_output').map(i=>typeof i.output==='string'?i.output:JSON.stringify(i.output));const targets=outputs.flatMap(s=>[...s.matchAll(/"agent_id"\s*:\s*"([^"]+)"/g)].map(m=>m[1]));assert.equal(targets.length,2,outputs.join('\n'));return reply(res,[call('wait_agent',{targets,timeout_ms:10000})],n);}
  return reply(res,[output('Parent complete')],n);
 }
 const child=input.includes('TRACE_CHILD_A')?'A':input.includes('TRACE_CHILD_B')?'B':null;
 if(child&&!childSteps.has(child)){childSteps.add(child);return reply(res,[call('exec_command',{cmd:child==='A'?'sleep 3; echo TRACE_FAILURE; exit 7':'sleep 4; echo TRACE_SUCCESS',yield_time_ms:10000,max_output_tokens:100})],n);}
 reply(res,[output(child?'Child '+child+' complete':'Auxiliary response')],n);
});await new Promise(r=>server.listen(3981,'127.0.0.1',r));
const engine=spawn('node',['/usr/local/lib/structure/mail/dist/codex-engine.mjs'],{env:{...process.env,CODEX_HOME:root},cwd:'/app',stdio:'inherit'});
const local=(path,data)=>new Promise((resolve,reject)=>{const req=http.request({socketPath:'/tmp/structure-codex-engine.sock',path,method:data?'POST':'GET'},res=>{let s='';res.on('data',c=>s+=c);res.on('end',()=>{try{const v=JSON.parse(s);res.statusCode===200?resolve(v):reject(Error(v.error));}catch(e){reject(e)}})});req.on('error',reject);req.end(data?JSON.stringify(data):undefined)});
async function until(fn,label){for(let i=0;i<300;i++){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw Error('Timeout: '+label)}
try{
 await until(async()=>(await local('/state')).ready,'engine ready');await local('/send',{id:crypto.randomUUID(),threadId:null,expectedTurnId:null,text:'TRACE_PARENT: spawn both reviewers and wait for them.'});
 const concurrent=await until(async()=>{const s=await local('/state');return s.trace.agents.length===3&&s.trace.spans.filter(x=>x.kind==='shellCommand'&&x.end===null).length===2?s:null},'two simultaneous child commands');
 assert.equal(concurrent.trace.agents.filter(a=>a.parentId===concurrent.mainId).length,2);assert(concurrent.trace.spans.some(s=>s.kind==='agentWait'&&s.relatedAgentIds.length===2));
 let final=await until(async()=>{const s=await local('/state');return s.threads.find(t=>t.id===s.mainId)?.turns.at(-1)?.status==='completed'&&s.trace.spans.some(s=>s.metadata.exitCode===7)&&s.threads.filter(t=>t.parentThreadId===s.mainId).length===2&&s.threads.filter(t=>t.parentThreadId===s.mainId).every(t=>t.turns.at(-1)?.status==='completed')?s:null},'completed trace with failure');
 assert(final.trace.spans.some(s=>s.kind==='agentSpawn'));assert(final.trace.spans.some(s=>s.status==='error'&&s.metadata.output?.includes('TRACE_FAILURE')));
 const countBefore=count,telemetryStart=Date.now();
 // Codex flushes its local log database asynchronously; wait for its records,
 // not another inference request, before asserting the adapter's native path.
 final=await until(async()=>{const s=await local('/state');return s.trace.modelCalls===countBefore&&s.trace.agents.every(a=>s.trace.spans.some(x=>x.agentId===a.id&&x.metadata.modelRequest))?s:null},'runtime telemetry for every native agent');
 assert(final.trace.spans.some(s=>s.kind==='modelToolCall'&&s.end!==null));
 assert.equal(count,countBefore,'passive trace monitoring caused a new model request');
 console.log('Observed model requests:',final.trace.modelCalls,'log flush/backfill wait ms:',Date.now()-telemetryStart);
 console.log('PASS native three-agent trace: immediate relationships, concurrent child commands, wait, error/output/duration, and passive completion');
 console.log('Command timing sources:',JSON.stringify(final.trace.spans.filter(s=>s.kind==='shellCommand').map(s=>({timing:s.timing,durationMs:s.durationMs,endTiming:s.endTiming}))));
 await writeFile('/artifacts/native-trace.json',JSON.stringify(final.trace,null,2));
}finally{engine.kill();server.close();}
