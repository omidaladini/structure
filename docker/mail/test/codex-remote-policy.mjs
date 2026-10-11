// Real remote TUI regression, synthetic provider, no credentials or network.
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const require=createRequire('/usr/local/lib/structure/mail/package.json');
const pty=require('node-pty');
const root='/tmp/remote-policy';await mkdir(root,{recursive:true});
const expectedModel=process.env.TEST_DEFAULT_MODEL==='1'?'gpt-6-astra':'test-model';
await writeFile(root+'/config.toml',(process.env.TEST_DEFAULT_MODEL==='1'?'':'model="test-model"\n')+'model_provider="mock"\n[tui]\nscreen_reader_detection_done=true\n[projects."/app"]\ntrust_level="trusted"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n');
let calls=0,thread=null,tui,output='';
const model=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;assert.equal(JSON.parse(raw).model,expectedModel);const n=++calls;const item={type:'message',id:'msg'+n,role:'assistant',status:'completed',content:[{type:'output_text',text:'POLICY_TEST_DONE',annotations:[]}]};const response={id:'resp'+n,object:'response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}};res.setHeader('content-type','text/event-stream');for(const e of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}])res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);res.end();});
await new Promise(r=>model.listen(3981,'127.0.0.1',r));
const env={...process.env,CODEX_HOME:root,TERM:'xterm-256color',STRUCTURE_CODEX_ENDPOINT:'ws://127.0.0.1:4545',STRUCTURE_CODEX_SOCKET:root+'/state.sock'};
const server=spawn('node',['/usr/local/lib/structure/mail/dist/codex-engine.mjs'],{cwd:'/app',env,stdio:'inherit'});
async function until(fn){for(let i=0;i<200;i++){const v=await fn();if(v)return v;await sleep(100)}throw Error('Timed out: '+output.slice(-2000))}
let ws;
try{
 await until(async()=>{try{return !!(await readFile('/tmp/structure-codex-ready.json','utf8'))}catch{return false}});
 ws=new WebSocket('ws://127.0.0.1:4545');await new Promise(r=>ws.onopen=r);
 let seq=0;const pending=new Map();
 ws.onmessage=e=>{const m=JSON.parse(e.data);if(!m.method&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result)}};
 const rpc=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
 await rpc('initialize',{clientInfo:{name:'policy_probe',version:'1'},capabilities:{experimentalApi:true}});ws.send(JSON.stringify({method:'initialized'}));
 async function run(extra=[]){
  output='';const before=calls,beforeTurns=thread?.turns.length||0;
  tui=pty.spawn('node',['/usr/local/lib/structure/mail/dist/codex-attach.mjs','codex','--dangerously-bypass-approvals-and-sandbox',...extra],{cwd:'/app',env,cols:120,rows:35,name:'xterm-256color'});
  tui.onData(s=>{output+=s;if(s.includes('\x1b[6n'))tui.write('\x1b[1;1R');});
  await until(()=>output.includes('YOLO')||output.includes('Ask Codex')||output.includes('context left'));
  await sleep(1200);tui.write('Reply POLICY_TEST_DONE');await sleep(150);tui.write('\r');
  await until(()=>calls>before);
  const list=await rpc('thread/list',{limit:10});const id=thread?.id||list.data[0].id;
  await until(async()=>{const r=await rpc('thread/read',{threadId:id,includeTurns:true});thread=r.thread;return thread.turns.length>beforeTurns && thread.turns.at(-1)?.status==='completed'});
  const content=await readFile(thread.path,'utf8');const context=content.split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter(v=>v.type==='turn_context').at(-1).payload;
  assert.equal(context.model,expectedModel);
  assert.equal(context.approval_policy,'never');assert.equal(context.sandbox_policy.type,'danger-full-access');
  const state=await until(async()=>{const value=await new Promise((resolve,reject)=>http.get({socketPath:root+'/state.sock',path:'/state'},r=>{let s='';r.on('data',d=>s+=d);r.on('end',()=>resolve(JSON.parse(s)))}).on('error',reject));return value.threads.find(t=>t.id===id)?.turns.some(t=>t.status==='completed')?value:null;});
  assert.equal(state.mainId,id,'Temporary internal thread replaced the main conversation');
  assert(state.threads.find(t=>t.id===id)?.turns.some(t=>t.status==='completed'),'Engine missed TUI-created conversation events');
  tui.kill();await sleep(500);tui=null;
 }
 assert.equal((await readFile(root+'/config.toml','utf8')).match(/^model\s*=\s*"([^"]+)"/m)?.[1],expectedModel);
 await run();console.log('PASS first remote TUI turn uses full Docker permissions');
 await rpc('thread/resume',{threadId:thread.id});
 await rpc('thread/settings/update',{threadId:thread.id,approvalPolicy:'on-request',sandboxPolicy:{type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:false,excludeSlashTmp:false}});
 await run();console.log('PASS automatic TUI resume repairs previous restrictive policy');
 await run(['resume',thread.id]);console.log('PASS explicit TUI resume uses full Docker permissions');
}finally{tui?.kill();ws?.close();server.kill();model.close();}
