import {picture} from './image-fixture.mjs';
// Real app-server, local model fixture: no provider credentials or paid inference.
import {spawn} from 'node:child_process';import http from 'node:http';import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';import {once} from 'node:events';import {randomUUID} from 'node:crypto';import {setTimeout as sleep} from 'node:timers/promises';import assert from 'node:assert/strict';import {join} from 'node:path';
const root=await mkdtemp('/tmp/structure-images-'),home=join(root,'home');await mkdir(home);
await writeFile(join(home,'config.toml'),'model="test-model"\nmodel_provider="mock"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n');
const png=picture();
const file=join(root,'result.png');await writeFile(file,png);
let calls=0,sawImage=false,viewSent=false,held=false;
const model=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;if(!req.url.includes('/responses')){res.end('{}');return;}
 calls++;if(raw.includes('HOLD_FOR_STEER')&&!held){held=true;await sleep(1500);}const payload=JSON.parse(raw);sawImage ||= raw.includes('input_image');const tool=raw.includes('SHOW_IMAGE')&&!viewSent;viewSent ||= tool;
 const item=tool?{type:'function_call',id:'tool_'+calls,call_id:'call_'+calls,name:'view_image',arguments:JSON.stringify({path:file}),status:'completed'}:{type:'message',id:'msg_'+calls,role:'assistant',status:'completed',content:[{type:'output_text',text:`Image received. ![Result](${file})`,annotations:[]}]};
 const response={id:'resp_'+calls,object:'response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}};res.setHeader('content-type','text/event-stream');
 const events=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...item,...(tool?{arguments:''}:{content:[]}),status:'in_progress'}},...(tool?[{type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:item.arguments}]:[{type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:item.content[0].text}]),{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}];for(const event of events)res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);res.end();});
await new Promise(r=>model.listen(3981,'127.0.0.1',r));
const env={...process.env,CODEX_HOME:home,STRUCTURE_CODEX_SOCKET:join(root,'engine.sock'),STRUCTURE_CODEX_ENDPOINT:'ws://127.0.0.1:4545',STRUCTURE_WEB_HOST:'127.0.0.1',STRUCTURE_WEB_PORT:'4546'};delete env.STRUCTURE_CODEX_OWNER_PID;delete env.STRUCTURE_MAIL_ADMIN;
const launch=name=>spawn(process.execPath,[new URL('../dist/'+name+'.mjs',import.meta.url).pathname],{env,cwd:'/app',stdio:['ignore','ignore','inherit']});
let engine,gateway,cookie='';const url='http://127.0.0.1:4546/codex/api/';
async function until(fn){for(let i=0;i<200;i++){try{const result=await fn();if(result)return result;}catch{}await sleep(100);}throw Error('Timed out');}
async function request(path,data,headers={}){return fetch(url+path,{method:data===undefined?'GET':'POST',headers:{cookie,'content-type':'application/json','x-structure-request':'1',...headers},body:data===undefined?undefined:JSON.stringify(data)});}
async function api(path,data){const res=await request(path,data);const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;}
async function stop(child){if(child?.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}}
try{
 engine=launch('codex-engine');gateway=launch('web-server');await until(async()=>{const res=await fetch(url+'auth');return res.ok;});
 assert.equal((await request('images',{data:'x'})).status,401);assert.equal((await request('images/'+'a'.repeat(64))).status,401);
 const key=(await readFile(join(home,'structure-web/access-key'),'utf8')).trim();const login=await request('login',{key});cookie=login.headers.get('set-cookie').split(';')[0];await until(async()=>(await api('state')).ready);
 assert.equal((await api('state')).capabilities.images,true);assert.equal((await request('images',{data:'bad'},{origin:'https://evil.example'})).status,403);
 assert.equal((await request('images',{data:'data:image/svg+xml;base64,PHN2Zy8+'})).status,400);
 // Greater than bounded()'s text cap: image bytes must not travel as shortened text.
 const upload=await api('images',{data:'data:image/png;base64,'+Buffer.concat([png,Buffer.alloc(200000)]).toString('base64')});
 const media=await request('images/'+upload.id);assert.equal(media.headers.get('content-type'),'image/png');assert.equal((await media.arrayBuffer()).byteLength,png.length+200000);
 const first={id:randomUUID(),text:'',images:[upload.id],threadId:null,expectedTurnId:null};assert.equal((await api('send',first)).status,'accepted');assert.equal((await api('send',first)).status,'accepted');
 const state=await until(async()=>{const s=await api('state');return s.threads[0]?.turns.at(-1)?.status==='completed'?s:null;});assert(sawImage,'model did not receive native input_image');assert.equal(calls,1);const id=state.mainId;
 const history=await api('history',{threadId:id});assert(history.data.some(t=>t.items.some(i=>i.structureImages?.length)),'images missing from paginated history');
 const user=state.threads.find(t=>t.id===id).turns[0].items.find(i=>i.type==='userMessage');assert(user.content.some(p=>p.structureImages?.length),'user image missing from cached transcript');assert(!JSON.stringify(state).includes('iVBORw0'),'base64 leaked into bounded snapshot');
 const reply=state.threads.find(t=>t.id===id).turns[0].items.find(i=>i.type==='agentMessage');assert(reply.structureImages?.length,'local Markdown result not rendered');assert.equal((await request('images/'+reply.structureImages[0].id)).status,200);
 assert.equal((await request('send',{...first,images:[]})).status,400,'same send identity accepted changed images');
 assert.equal((await api('send',{id:randomUUID(),threadId:id,text:'HOLD_FOR_STEER',expectedTurnId:null})).status,'accepted');
 const active=await until(async()=>{const s=await api('state');const t=s.threads.find(t=>t.id===id)?.turns.at(-1);return t?.status==='inProgress'?t:null;});
 assert.equal((await api('send',{id:randomUUID(),threadId:id,text:'',images:[upload.id],expectedTurnId:active.id})).status,'accepted');
 await until(async()=>{const s=await api('state');const t=s.threads.find(t=>t.id===id)?.turns.find(t=>t.id===active.id);return t?.status==='completed'&&t.items.some(i=>i.type==='userMessage'&&i.content.some(p=>p.structureImages?.length));});
 assert.equal((await api('send',{id:randomUUID(),threadId:id,text:'SHOW_IMAGE',expectedTurnId:null})).status,'accepted');
 const shown=await until(async()=>{const s=await api('state');const t=s.threads.find(t=>t.id===id)?.turns.at(-1);return t?.status==='completed'&&t.items.some(i=>i.type==='imageView')?t:null;});assert(shown.items.find(i=>i.type==='imageView').structureImages?.length,'native view_image result missing');
 const before=calls;await stop(gateway);gateway=launch('web-server');await until(async()=>(await api('state')).ready);assert.equal((await request('images/'+upload.id)).status,200);assert.equal(calls,before);
 await stop(engine);engine=launch('codex-engine');const restored=await until(async()=>{const s=await api('state');return s.ready&&s.mainId===id?s:null;});assert(restored.threads.some(t=>t.turns.some(turn=>turn.items.some(i=>i.structureImages?.length))));assert.equal((await api('send',first)).status,'accepted');assert.equal(calls,before);
 console.log('PASS native images: authenticated upload/download, origin checks, image-only start/steer reaching model, large-image projection, viewed/Markdown output, duplicate protection and reconnect/restart history');
}finally{await stop(gateway);await stop(engine);await new Promise(r=>model.close(r));await rm(root,{recursive:true,force:true});}
