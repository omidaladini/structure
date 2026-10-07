// Run against the pre-trace image, mounting only the candidate gateway/assets.
import {spawn} from 'node:child_process';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {once} from 'node:events';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const root='/tmp/web-hot-upgrade';await mkdir(root,{recursive:true});
await writeFile(root+'/config.toml','model="test-model"\nmodel_provider="mock"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n');
let calls=0;
const model=http.createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=c;const p=JSON.parse(raw),n=++calls;
 const tool=(p.tools||[]).flatMap(t=>t.type==='namespace'?t.tools.map(v=>({...v,namespace:t.name})):[t]).find(t=>t.name==='exec_command');
 const item=n===1?{type:'function_call',id:'fc',call_id:'call',name:tool.name,namespace:tool.namespace,arguments:JSON.stringify({cmd:'sleep 8; echo UNINTERRUPTED',yield_time_ms:10000,max_output_tokens:100}),status:'completed'}:{type:'message',id:'msg',role:'assistant',status:'completed',content:[{type:'output_text',text:'Work completed',annotations:[]}]};
 const response={id:'r'+n,object:'response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}};
 res.setHeader('content-type','text/event-stream');for(const e of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}])res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);res.end();
});await new Promise(r=>model.listen(3981,'127.0.0.1',r));
const base='/usr/local/lib/structure/mail/',env={...process.env,CODEX_HOME:root};
const launch=path=>spawn('node',[base+path],{env,cwd:'/app',stdio:'inherit'});
const engine=launch('dist/codex-engine.mjs');let gateway=launch('dist/web-server.mjs');
const local=path=>new Promise((resolve,reject)=>http.get({socketPath:'/tmp/structure-codex-engine.sock',path},r=>{let text='';r.on('data',c=>text+=c);r.on('end',()=>resolve(JSON.parse(text)));}).on('error',reject));
async function until(fn){for(let i=0;i<200;i++){try{const r=await fn();if(r)return r;}catch{}await sleep(100);}throw Error('Timed out');}
async function stop(child){if(child.exitCode===null){const done=once(child,'exit');child.kill();await done;}}
async function codexPids(){const result=[];for(const p of await readdir('/proc')){try{const cmd=await readFile('/proc/'+p+'/cmdline','utf8');if(cmd.includes('app-server')&&cmd.includes('codex'))result.push(p);}catch{}}return result.sort();}
let cookie='';
const web=async(path,data)=>{const r=await fetch('http://127.0.0.1:4546/codex/api/'+path,{method:data?'POST':'GET',headers:{cookie,'x-structure-request':'1','content-type':'application/json'},body:data?JSON.stringify(data):undefined});assert.equal(r.status,200);return r;};
try{
 await until(async()=>{const s=await local('/state');assert(!s.trace,'Must run against a pre-trace image');return s.ready;});
 await until(async()=>(await fetch('http://127.0.0.1:4546/codex/api/auth')).ok);
 const key=(await readFile(root+'/structure-web/access-key','utf8')).trim();cookie=(await web('login',{key})).headers.get('set-cookie').split(';')[0];
 await web('send',{id:crypto.randomUUID(),threadId:null,expectedTurnId:null,text:'Run the command'});
 const before=await until(async()=>{const s=await local('/state');return s.threads.some(t=>t.turns.some(t=>t.items.some(i=>i.type==='commandExecution'&&i.status==='inProgress')))?s:null;});
 const pids=await codexPids();assert(pids.length>0);
 await stop(gateway);gateway=launch('candidate/web-server.mjs');
 const upgraded=await until(async()=>{const s=await(await web('state')).json();return s.trace?.version===2?s:null;});
 assert.equal(upgraded.mainId,before.mainId);assert.equal(engine.exitCode,null);assert.deepEqual(await codexPids(),pids);
 const complete=await until(async()=>{const s=await(await web('state')).json();return s.trace?.spans.some(s=>s.kind==='shellCommand'&&s.end!==null&&s.metadata.output?.includes('UNINTERRUPTED'))&&s.threads.some(t=>t.turns.some(t=>t.status==='completed'))?s:null;});
 assert(complete.trace.spans.some(s=>s.kind==='shellCommand'&&s.end!==null));assert.equal(calls,2);assert.deepEqual(await codexPids(),pids);
 // Verify the browser's actual SSE snapshot carries the same trace as /state.
 const stream=await web('events'),reader=stream.body.getReader();let text='';while(!text.includes('\n\n')){const r=await reader.read();text+=new TextDecoder().decode(r.value);}
 const first=JSON.parse(text.split('\n').find(l=>l.startsWith('data: ')).slice(6));assert.equal(first.trace.version,2);await reader.cancel();
 console.log('PASS live gateway upgrade: old engine/app-server PIDs and thread unchanged; in-flight native command completed; same cookie, new trace in HTTP and SSE; no extra inference');
}finally{await stop(gateway);await stop(engine);model.close();}
