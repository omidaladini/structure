// Actual menu, native Codex TUI/app-server and nested Zellij; synthetic model only.
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const require=createRequire('/usr/local/lib/structure/mail/package.json'),pty=require('node-pty');
const root='/tmp/session-lifecycle';await mkdir(root,{recursive:true});
await writeFile(root+'/config.toml','model="test-model"\nmodel_provider="mock"\n[tui]\nscreen_reader_detection_done=true\n[projects."/app"]\ntrust_level="trusted"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n');
let calls=0;
const model=http.createServer(async(req,res)=>{for await(const _ of req){}const n=++calls;const item={type:'message',id:'msg'+n,role:'assistant',status:'completed',content:[{type:'output_text',text:'LIFECYCLE_REPLY_'+n,annotations:[]}]};const response={id:'resp'+n,object:'response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}};res.setHeader('content-type','text/event-stream');for(const e of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}])res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);res.end();});
await new Promise(r=>model.listen(3981,'127.0.0.1',r));
const config={app:'lifecycle',animation:false,initial:null,entries:[
 {name:'claude',label:'Claude',command:['node','-e','console.log("PEER_CLAUDE");setInterval(()=>{},1000)']},
 {name:'codex',label:'Codex',command:['codex','--dangerously-bypass-approvals-and-sandbox']},
 {name:'opencode',label:'OpenCode',command:['node','-e','console.log("PEER_OPENCODE");setInterval(()=>{},1000)']},
]};
const env={...process.env,CODEX_HOME:root,TERM:'xterm-256color',STRUCTURE_PERSISTENT:'1',STRUCTURE_LAUNCHER_CONFIG:JSON.stringify(config)};
for(const key of Object.keys(env))if(key.startsWith('STRUCTURE_MAIL_'))delete env[key];
const supervisor=spawn('node',['/usr/local/lib/structure/mail/dist/persistent.mjs'],{cwd:'/app',env,stdio:'inherit'});
let tui,output='',mainId;
async function until(fn,label){for(let i=0;i<300;i++){const value=await fn();if(value)return value;await sleep(100)}throw Error('Timed out '+label+': '+output.slice(-2500))}
async function processes(){const result=[];for(const pid of await readdir('/proc')){if(!/^\d+$/.test(pid))continue;try{const args=(await readFile('/proc/'+pid+'/cmdline','utf8')).split('\0');if(args[1]?.endsWith('/codex-engine.mjs')||args[1]?.endsWith('/codex-session.mjs')||args[1]?.endsWith('/codex-attach.mjs')||args[0]?.endsWith('/codex'))result.push({pid:Number(pid),args});}catch{}}return result;}
async function local(){return new Promise((resolve,reject)=>http.get({socketPath:'/tmp/structure-codex-engine.sock',path:'/state'},r=>{let s='';r.on('data',d=>s+=d);r.on('end',()=>resolve(JSON.parse(s)))}).on('error',reject))}
function openLauncher(){output='';tui=pty.spawn('node',['/usr/local/lib/structure/mail/dist/attach.mjs'],{cwd:'/app',env,cols:120,rows:38,name:'xterm-256color'});tui.onData(s=>{output+=s;if(s.includes('\x1b[6n'))tui.write('\x1b[1;1R');});}
async function menu(){await until(()=>output.includes('SELECT YOUR HARNESS'),'menu');output='';}
async function stopped(){await until(async()=>(await processes()).length===0,'all Codex processes stopped');await assert.rejects(local());}
async function stateReady(){return until(async()=>{try{const s=await local();return s.ready?s:null}catch{return null}},'Codex ready')}
let cookie;
async function web(path,data){return fetch('http://127.0.0.1:4546/codex/api/'+path,{method:data?'POST':'GET',headers:{cookie:cookie||'','x-structure-request':'1','content-type':'application/json'},body:data?JSON.stringify(data):undefined});}
try{
 await until(async()=>{try{return (await fetch('http://127.0.0.1:4546/codex/api/auth')).ok}catch{return false}},'web service');
 const key=(await readFile(root+'/structure-web/access-key','utf8')).trim();const login=await web('login',{key});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await web('state')).status,503);assert.equal((await web('send',{text:'must not start'})).status,503);await stopped();assert.equal(calls,0);
 openLauncher();await menu();await stopped();
 for(const [choice,marker] of [['claude','PEER_CLAUDE'],['opencode','PEER_OPENCODE']]){tui.write(choice+'\n');await until(()=>output.includes(marker),choice);await stopped();output='';tui.write('\x03');await menu();}
 console.log('PASS menu, Claude, OpenCode and browser visits start no Codex');
 tui.write('codex\n');await stateReady();await until(()=>output.includes('Ask Codex')||output.includes('context left')||output.includes('YOLO'),'native TUI');await sleep(1200);
 tui.write('Reply hello');await sleep(100);tui.write('\r');
 let state=await until(async()=>{const s=await local();return s.threads.some(t=>t.turns.some(t=>t.status==='completed'))?s:null},'native turn');mainId=state.mainId;assert(calls>=1);
 const reply=await web('send',{id:crypto.randomUUID(),threadId:mainId,expectedTurnId:null,text:'hello from browser'});assert.equal(reply.status,200);
 await until(async()=>{const s=await local();return s.threads.find(t=>t.id===mainId)?.turns.filter(t=>t.status==='completed').length===2},'browser turn');assert(calls>=2);
 const engine=(await processes()).find(p=>p.args[1]?.endsWith('/codex-engine.mjs')).pid;
 const duplicate=spawn('node',['/usr/local/lib/structure/mail/dist/codex-session.mjs','codex'],{env,stdio:'ignore'});
 assert.notEqual(await new Promise(r=>duplicate.once('exit',r)),0);assert((await processes()).some(p=>p.pid===engine));
 output='';tui.write('\x03');await sleep(200);tui.write('\x03');await menu();await stopped();assert.equal((await web('state')).status,503);
 console.log('PASS TUI and browser share one session; duplicate owner rejected; TUI exit stops backend');
 tui.write('codex\n');state=await stateReady();assert.equal(state.mainId,mainId);assert.equal(state.threads.find(t=>t.id===mainId).turns.filter(t=>t.status==='completed').length,2);
 // SIGKILL the owner, bypassing all normal cleanup handlers.
 const owner=(await processes()).find(p=>p.args[1]?.endsWith('/codex-session.mjs')).pid;process.kill(owner,'SIGKILL');await stopped();await menu();
 console.log('PASS reopening restores saved history; abrupt owner death reaps backend and releases lock');
 tui.write('codex\n');await stateReady();
 const crashed=(await processes()).find(p=>p.args[1]?.endsWith('/codex-engine.mjs')).pid;process.kill(crashed,'SIGKILL');await stopped();await menu();
 console.log('PASS backend crash closes its TUI and does not respawn a harness');
 tui.write('all\n');await stateReady();await until(()=>output.includes('PEER_CLAUDE'),'All peers');
 // Zellij's session owner must clean up Codex too, just like the peer panes.
 output='';tui.write('\x19');await sleep(100);tui.write('q');await menu();await stopped();
 console.log('PASS leaving All stops Codex alongside the other harnesses');
 tui.write('0');await until(()=>output.includes('Detached'),'launcher detach');await stopped();assert.equal(supervisor.exitCode,null);
 console.log('PASS detached workspace retains infrastructure only; no automatic Codex restart');
}finally{tui?.kill();supervisor.kill();model.close();}
