// Disposable real-Codex integration probe. No provider credentials or real models.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
const root = '/tmp/structure-web-native';
await mkdir(root, {recursive:true});
await mkdir(root + '/home', {recursive:true});
const expectedModel=process.env.TEST_DEFAULT_MODEL==='1'?'gpt-6-astra':'test-model';
await writeFile(root+'/home/config.toml', `${process.env.TEST_DEFAULT_MODEL==='1'?'':'model="test-model"\n'}model_provider="mock"\n[model_providers.mock]\nname="Mock"\nbase_url="http://127.0.0.1:3981/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`);
let calls = 0, toolProbes = 0, mailProbe = false, mailboxInstructionsSeen = false;
const model=http.createServer(async(req,res)=>{
  let raw=''; for await(const c of req)raw+=c;
  if(!req.url.includes('/responses')){res.end('{}');return;}
  const payload = JSON.parse(raw);
  assert.equal(payload.model,expectedModel);
  // Codex can expose tools directly or through functions.exec with deferred MCP namespaces.
  const tools = payload.tools ?? payload.input.flatMap(i=>i.type==='additional_tools' ? i.tools : []);
  const codeMode = tools.some(t=>t.name==='functions' && t.tools?.some(x=>x.type==='custom' && x.name==='exec'));
  const n = ++calls;
  if (raw.includes('Your Structure mailbox is codex.')) mailboxInstructionsSeen = true;
  function invoke(item) {
    const custom = item.type === 'custom_tool_call';
    const field = custom ? 'input' : 'arguments';
    const response={id:'resp_'+n,object:'response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}};
    res.setHeader('content-type','text/event-stream');
    for (const event of [
      {type:'response.created',response:{...response,status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item:{...item,[field]:'',status:'in_progress'}},
      {type:custom?'response.custom_tool_call_input.delta':'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:item[field]},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response},
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  }
  const exec = input => invoke({type:'custom_tool_call',namespace:'functions',name:'exec',
    id:'ctc_'+n,call_id:'call_'+n,input,status:'completed'});
  if (process.env.TEST_MAIL === '1' && !mailProbe && raw.includes('STRUCTURE_MAILBOX_MCP_PROBE')) {
    mailProbe = true;
    if (codeMode) {
      assert(raw.includes('mcp__structure_mail'), 'Deferred mailbox namespace missing');
      return exec('text(await tools.mcp__structure_mail__list_agents({}))');
    }
    const namespace = tools.find(t=>t.type==='namespace' && t.name==='mcp__structure_mail');
    assert(namespace?.tools.some(t=>t.name==='list_agents'), 'Mailbox tool schema not visible to the model');
    return invoke({type:'function_call',id:'mail_'+n,call_id:'mail_call_'+n,namespace:namespace.name,name:'list_agents',arguments:'{}',status:'completed'});
  }
  if (process.env.TEST_EXEC === '1' && raw.includes('EXECUTION_PERMISSION_PROBE_' + (toolProbes + 1))) {
    const probe = ++toolProbes;
    const command = `printf 'executed-${probe}' > /tmp/structure-full-permission-probe-${probe}`;
    if (codeMode) return exec(`text(await tools.exec_command(${JSON.stringify({cmd:command})}))`);
    const available = tools.flatMap(t => t.type === 'namespace' ? t.tools.map(v => ({...v, namespace:t.name})) : [t]);
    const tool = available.find(t => ['exec_command', 'shell_command', 'shell'].includes(t.name));
    assert(tool, 'No native command tool: ' + available.map(t => t.name).join(', '));
    const args = tool.name === 'exec_command' ? {cmd:command,max_output_tokens:100} : tool.name === 'shell_command' ? {command} : {command:['sh','-c',command]};
    return invoke({type:'function_call',id:'fc_'+n,call_id:'call_'+n,name:tool.name,arguments:JSON.stringify(args),status:'completed',...(tool.namespace ? {namespace:tool.namespace} : {})});
  }
  const text = `The connection is working.\n\nI'm in the **same conversation** as your terminal. Here's a small example:\n\n\`\`\`typescript\nconst workspace = "structure";\nconsole.log(workspace);\n\`\`\`\n\nYou can close this window and pick up where you left off. Reply ${n}.`;
  const item={type:'message',id:'msg_'+n,role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
  const response={id:'resp_'+n,object:'response',created_at:Math.floor(Date.now()/1000),status:'completed',output:[item],usage:{input_tokens:10,output_tokens:30,total_tokens:40}};
  res.setHeader('content-type','text/event-stream');
  const emit=e=>res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  emit({type:'response.created',response:{...response,status:'in_progress',output:[]}});
  emit({type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}});
  for (const delta of text.match(/.{1,20}|\n/g)) { await sleep(70);emit({type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta}); }
  emit({type:'response.output_item.done',output_index:0,item});emit({type:'response.completed',response});res.end();
});
await new Promise(r=>model.listen(3981,'127.0.0.1',r));
const base = new URL('../dist/',import.meta.url).pathname;
const env = {...process.env,CODEX_HOME:root+'/home',STRUCTURE_MAIL_APP:'Preview',STRUCTURE_WEB_HOST:'0.0.0.0'};
if (process.env.TEST_MAIL !== '1') delete env.STRUCTURE_MAIL_ADMIN;
let engine, gateway;
const launch = name => { const child=spawn(process.execPath,[base+name+'.mjs'],{env,stdio:['ignore','inherit','inherit'],cwd:'/app'});return child; };
async function until(fn) { for(let i=0;i<150;i++){try{const value=await fn();if(value)return value;}catch{}await sleep(100);}throw new Error('Wait timed out'); }
const local = (path,data) => new Promise((resolve,reject)=>{
  const req=http.request({socketPath:'/tmp/structure-codex-engine.sock',path,method:data===undefined?'GET':'POST'},res=>{let raw='';res.on('data',c=>raw+=c);res.on('end',()=>{try{const v=JSON.parse(raw);res.statusCode===200?resolve(v):reject(new Error(JSON.stringify(v)));}catch(e){reject(e);}})});req.on('error',reject);req.end(data===undefined?undefined:JSON.stringify(data));
});
async function stop(child){if(child?.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}}
try {
  engine=launch('codex-engine');gateway=launch('web-server');
  await until(async()=> (await local('/state')).ready);
  const key=(await readFile(root+'/home/structure-web/access-key','utf8')).trim();
  const url='http://127.0.0.1:4546/codex/api/';
  const denied=await fetch(url+'state');assert.equal(denied.status,401);
  const wrongOrigin=await fetch(url+'login',{method:'POST',headers:{'content-type':'application/json','x-structure-request':'1',origin:'https://evil.test'},body:JSON.stringify({key})});assert.equal(wrongOrigin.status,403);
  const login=await fetch(url+'login',{method:'POST',headers:{'content-type':'application/json','x-structure-request':'1'},body:JSON.stringify({key})});assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const browser=async(path,data)=>{const r=await fetch(url+path,{method:data===undefined?'GET':'POST',headers:{cookie,'content-type':'application/json','x-structure-request':'1'},body:data===undefined?undefined:JSON.stringify(data)});const v=await r.json();assert.equal(r.status,200,JSON.stringify(v));return v;};
  // Regression: a person may spend minutes signing in before the first turn.
  if (process.env.TEST_MAIL === '1') {
    if (process.env.SKIP_INITIAL_WAIT !== '1') await sleep(35_000);
    const monitor=JSON.parse(await readFile(env.STRUCTURE_MAIL_MONITOR,'utf8'));
    const agents=await new Promise((resolve,reject)=>{
      const req=http.request({socketPath:monitor.socket,path:'/rpc',method:'POST',headers:{authorization:'Bearer '+monitor.token}},res=>{
        let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve(JSON.parse(raw)));
      });req.on('error',reject);req.end(JSON.stringify({op:'list_agents'}));
    });
    assert.equal(agents.find(a=>a.id==='codex').status,'starting','Mailbox went offline before its first conversation');
  }
  const first={id:randomUUID(),text:'Hello from my phone. Is this the same Codex?',threadId:null,expectedTurnId:null};
  assert.equal((await browser('send',first)).status,'accepted');
  const started=await browser('state');const id=started.mainId;assert(id);
  const duplicate=await browser('send',first);assert.equal(duplicate.status,'accepted');await until(()=>calls===1);
  await until(async()=> (await local('/state')).threads.find(t=>t.id===id)?.turns[0]?.status==='completed');
  const trace=(await local('/state')).trace;
  assert.equal(trace.version,2);assert.equal(trace.runId,id);
  const output=trace.spans.find(s=>s.kind==='responseOutput');assert(output);assert.equal(output.timing,'native');assert(output.end>=output.start);assert(trace.modelCalls===null||trace.modelCalls>0);
  console.log('PASS native timestamped output spans, turn identity, and honest model telemetry');
  console.log('PASS browser auth, origin, first send and duplicate suppression');
  // Attach another real protocol client to the existing active engine.
  const history=await local('/history',{threadId:(await local('/state')).mainId,limit:1});
  assert.equal(history.data.length,1);
  await assert.rejects(local('/history',{threadId:(await local('/state')).mainId,limit:0}),/page size/);
  const ws=new WebSocket('ws://127.0.0.1:4545');await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let seq=0;const waiting=new Map();
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(!m.method&&waiting.has(m.id)){const p=waiting.get(m.id);waiting.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}};
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{const n=++seq;waiting.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
  await rpc('initialize',{clientInfo:{name:'structure_test_terminal',version:'1'},capabilities:{experimentalApi:true}});ws.send(JSON.stringify({method:'initialized'}));
  if (process.env.TEST_MAIL === '1') {
    const config = await rpc('config/read',{includeLayers:false,cwd:'/app'});
    assert(config.config.mcp_servers.structure_mail, 'Mailbox configuration missing from app-server');
    assert(config.config.hooks.SessionStart, 'Mailbox hooks missing from app-server');
    const hooks = await rpc('hooks/list',{cwds:['/app']});
    assert(hooks.data.flatMap(e=>e.hooks).every(h=>h.trustStatus==='trusted'), 'Generated mailbox hooks still require TUI review');
    const inventory = await rpc('mcpServerStatus/list',{threadId:id});
    const mailbox = inventory.data.find(s=>s.name==='structure_mail');
    assert(mailbox?.tools?.get_messages, 'Mailbox MCP tools not loaded');
    assert(mailbox.tools.peek?.description && mailbox.tools.watch?.description, 'Observe tools missing from the native MCP inventory');
    assert(mailboxInstructionsSeen, 'Mailbox SessionStart instructions not injected');
    console.log('PASS mailbox MCP inventory and startup instructions after a delayed first conversation');
  }
  const resumed = await rpc('thread/resume',{threadId:id});
  assert.equal(resumed.thread.id,id);
  assert.equal(resumed.approvalPolicy,'never');
  assert.equal(resumed.sandbox.type,'dangerFullAccess');
  const native=await rpc('turn/start',{threadId:id,input:[{type:'text',text:'A message from the terminal client',text_elements:[]}]});
  await until(async()=> (await local('/state')).threads.find(t=>t.id===id)?.turns.length===2);
  await stop(gateway);gateway=launch('web-server');
  await until(async()=> (await browser('state')).ready);
  await until(async()=> (await local('/state')).threads.find(t=>t.id===id)?.turns[1]?.status==='completed');
  assert.equal(calls,2);
  console.log('PASS second client shares thread; gateway restart leaves turn running');
  // Regression: the terminal switches away from a non-empty web conversation.
  // Do not rely on turn/started reaching an unsubscribed web client.
  const {thread: nextThread}=await rpc('thread/start',{cwd:'/app',approvalPolicy:'never',sandbox:'danger-full-access'});
  await until(async()=> (await local('/state')).mainId===nextThread.id);
  await rpc('turn/start',{threadId:nextThread.id,input:[{type:'text',text:'Continue in the new terminal conversation',text_elements:[]}]});
  await until(async()=> {
    const state=await local('/state');const thread=state.threads.find(t=>t.id===nextThread.id);
    return state.mainId===nextThread.id&&thread?.turns[0]?.status==='completed'&&thread.turns[0].items.some(i=>i.type==='agentMessage');
  });
  assert.equal(calls,3,'Following a terminal conversation must not send another prompt');
  await local('/prepare-attach',{threadId:id});
  await rpc('thread/resume',{threadId:id,excludeTurns:true});
  await until(async()=> {const state=await local('/state');return state.mainId===id&&state.threads.find(t=>t.id===id)?.turns.length===2;});
  ws.close();
  console.log('PASS web follows new terminal conversation and resumed history without additional inference');
  await stop(engine);engine=launch('codex-engine');
  const restored=await until(async()=> {const s=await local('/state');return s.ready&&s.threads.find(t=>t.id===id)?.turns.length===2?s:null;});
  assert.equal(restored.mainId,id);
  assert(restored.trace.spans.filter(s=>s.agentId===id).length>=2, 'Activity history lost across engine restart');
  assert.equal(restored.trace.version,2);
  assert.equal((await browser('send',first)).status,'accepted');assert.equal(calls,3);
  console.log('PASS engine restart restores thread and persistent send identity');
  if (process.env.TEST_MAIL === '1') {
    const admin=JSON.parse(await readFile(env.STRUCTURE_MAIL_ADMIN,'utf8'));
    const mail=(ctx,op,args={})=>new Promise((resolve,reject)=>{
      const req=http.request({socketPath:ctx.socket,path:'/rpc',method:'POST',headers:{authorization:'Bearer '+ctx.token}},res=>{
        let raw='';res.on('data',c=>raw+=c);res.on('end',()=>{const value=JSON.parse(raw);res.statusCode===200?resolve(value):reject(new Error(JSON.stringify(value)));});
      });req.on('error',reject);req.end(JSON.stringify({op,args}));
    });
    const sender={socket:admin.socket,token:'synthetic-mail-sender-token-000000000000'};
    await mail(admin,'register',{agent:'claude',harness:'claude',token:sender.token,target:{adapter:'test'}});
    await mail(sender,'send_message',{recipient:'codex',body:'Synthetic mailbox body must be fetched, never injected.',idempotency_key:'web-native-wake'});
    const woken=await until(async()=>{const s=await local('/state');const t=s.threads.find(t=>t.id===id);return t?.turns.length===3&&t.turns[2].status==='completed'?t:null;});
    const text=JSON.stringify(woken.turns[2].items);
    assert(text.includes('You have a message from Claude.'));
    assert(!text.includes('Synthetic mailbox body must be fetched'));
    console.log('PASS persistent mailbox wakes Codex without any TUI and injects only sender notice');
    assert.equal((await browser('send',{id:randomUUID(),text:'STRUCTURE_MAILBOX_MCP_PROBE',threadId:id,expectedTurnId:null})).status,'accepted');
    const checked = await until(async()=>{const s=await local('/state');const t=s.threads.find(t=>t.id===id);return t?.turns.length===4&&t.turns[3].status==='completed'?t:null;});
    const call = checked.turns[3].items.find(i=>i.type==='mcpToolCall' && i.server==='structure_mail' && i.tool==='list_agents');
    assert(call, 'The model could not invoke the mailbox MCP tool: '+JSON.stringify(checked.turns[3].items));
    assert.equal(call.status,'completed',JSON.stringify(call));
    assert(!call.error && !call.result?.isError, JSON.stringify(call));
    assert(JSON.stringify(call.result).includes('codex'));
    console.log('PASS actual model-side MCP mailbox call, without shell fallback or manual registration');
  }
  if (process.env.TEST_EXEC === '1') {
    for (const probe of [1,2]) {
      if (probe === 2) {
        await stop(engine); engine=launch('codex-engine');
        await until(async()=> (await local('/state')).ready);
      }
      const before = (await local('/state')).threads.find(t=>t.id===id).turns.length;
      const sent = await browser('send',{id:randomUUID(),text:'EXECUTION_PERMISSION_PROBE_'+probe,threadId:id,expectedTurnId:null});
      assert.equal(sent.status,'accepted');
      await until(async()=> {
        const state = await local('/state');
        assert.equal(state.requests.length,0,'Unexpected permission request');
        const t = state.threads.find(t=>t.id===id);
        return t?.turns.length===before+1 && t.turns.at(-1).status==='completed';
      });
      assert.equal(await readFile('/tmp/structure-full-permission-probe-'+probe,'utf8'),'executed-'+probe);
    }
    console.log('PASS native command execution without approvals, outside project directory, before and after engine restart');
  }
  await writeFile('/tmp/structure-web-native-ready','ready');
  if(process.env.KEEP_PREVIEW==='1') await new Promise(()=>{});
} finally { await stop(gateway);await stop(engine);model.close(); }
