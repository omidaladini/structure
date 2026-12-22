import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { register } from 'tsx/esm/api';
register();
const {accessVerifier,mcpHandler}=await import('../src/mcp/server.ts');
const {projectResult,WorkspaceSource,readerScript}=await import('../src/mcp/source.ts');
const {writeMcpConfig,readMcpConfig,validateTunnel}=await import('../src/mcp/config.ts');
const {connectorConfig,runForeground}=await import('../src/tunnel/runtime.ts');
const {enableMcpProject,verifyMcpProject,knownMcpApp,oauthConfiguration}=await import('../src/mcp/cloudflare.ts');
const {projectDiscovery}=await import('../src/mcp/discovery.ts');
const {CloudflareAPI}=await import('../src/tunnel/cloudflare.ts');
const state={domain:'app.example.com',accountId:'account',teamName:'team',audience:'browser',accessId:'browser-id'};
const project=name=>({hostname:`${name}-mcp.${state.domain}`,accessId:`id-${name}`,audience:`aud-${name}`,emails:['person@example.com'],enabled:true});
const registry=()=>({version:1,domain:state.domain,accountId:state.accountId,teamName:state.teamName,projects:{alpha:project('alpha'),beta:project('beta')}});
const {privateKey,publicKey}=await generateKeyPair('RS256');
const jwk={...await exportJWK(publicKey),kid:'test'};
const verify=accessVerifier('team',createLocalJWKSet({keys:[jwk]}));
async function token(audience='aud-alpha',overrides={}) {
  return new SignJWT({email:'person@example.com',...overrides}).setProtectedHeader({alg:'RS256',kid:'test'}).setIssuer('https://team.cloudflareaccess.com').setAudience(audience).setSubject('person').setIssuedAt().setExpirationTime('5m').sign(privateKey);
}
function call(port,host,body,headers={},method='POST',path='/mcp') {
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,headers:{host,accept:'application/json, text/event-stream','content-type':'application/json',...headers}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>{let data;try{data=JSON.parse(text);}catch{}resolve({status:res.statusCode,data,text});});
    });req.setTimeout(5000,()=>req.destroy(new Error('HTTP test timed out')));req.on('error',reject);req.end(typeof body==='string'?body:JSON.stringify(body));
  });
}
async function fixture(t, options={}) {
  let config=registry();const reads=[];
  const handler=mcpHandler({...options,domain:state.domain,config:async()=>config,verify,read:async(name,op,args)=>{reads.push({name,op,args});return {visible:name};}});
  const server=createServer((req,res)=>{void handler(req,res).then(handled=>{if(!handled)res.writeHead(404).end();});});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(r=>{server.closeAllConnections();server.close(r);}));
  return {port:server.address().port,reads,config,setConfig:c=>{config=c;}};
}
const rpc=(method,params={})=>({jsonrpc:'2.0',id:1,method,params});

test('all MCP protocol operations require the exact project audience and allowlisted identity',async t=>{
  const f=await fixture(t);const body=rpc('tools/call',{name:'get_mailbox',arguments:{}});
  for(const jwt of [undefined,await token('aud-beta'),await token('browser'),await token('aud-alpha',{email:'stranger@example.com'}),'forged']){
    const headers=jwt?{'cf-access-jwt-assertion':jwt}:{};
    for(const requestBody of [rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}),rpc('tools/list'),body]){
      assert.equal((await call(f.port,project('alpha').hostname,requestBody,headers)).status,401);
    }
  }
  assert.equal(f.reads.length,0);
  const good=await call(f.port,project('alpha').hostname,body,{'cf-access-jwt-assertion':await token()});
  assert.equal(good.status,200);assert.equal(good.data.result.isError,undefined);
  assert.equal(f.reads[0].name,'alpha');assert.equal(f.reads[0].op,'mailbox');
  f.config.projects.alpha.enabled=false;
  assert.equal((await call(f.port,project('alpha').hostname,body,{'cf-access-jwt-assertion':await token()})).status,404);
  assert.equal(f.reads.length,1);
});

test('expired, wrong-issuer and missing-expiry Access assertions fail verification',async()=>{
  for(const props of [{iss:'https://other.cloudflareaccess.com',exp:Math.floor(Date.now()/1000)+60},{iss:'https://team.cloudflareaccess.com',exp:1},{iss:'https://team.cloudflareaccess.com'}]){
    const jwt=await new SignJWT({email:'person@example.com',sub:'person',iat:Math.floor(Date.now()/1000),aud:'aud-alpha',...props}).setProtectedHeader({alg:'RS256',kid:'test'}).sign(privateKey);
    await assert.rejects(verify(jwt,project('alpha')));
  }
});

test('MCP initialization and tools are interoperable, read-only and strictly scoped',async t=>{
  const f=await fixture(t);const headers={'cf-access-jwt-assertion':await token()};const host=project('alpha').hostname;
  const init=await call(f.port,host,rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}),headers);
  assert.equal(init.status,200);assert.equal(init.data.result.serverInfo.name,'structure-alpha');
  const listed=await call(f.port,host,rpc('tools/list'),headers);
  assert.deepEqual(listed.data.result.tools.map(t=>t.name).sort(),['get_activity','get_conversation','get_mailbox','get_workspace_status','git_diff','git_log','list_tree','read_file','search_files']);
  for(const tool of listed.data.result.tools){assert.equal(tool.annotations.readOnlyHint,true);assert.equal(tool.annotations.destructiveHint,false);}
  for(const args of [{project:'beta'},{limit:500},{before:'../../secret'}]){
    const result=await call(f.port,host,rpc('tools/call',{name:'get_mailbox',arguments:args}),headers);
    assert(result.data.error||result.data.result?.isError);
  }
  const unknown=await call(f.port,host,rpc('tools/call',{name:'send_message',arguments:{}}),headers);
  assert(unknown.data.error||unknown.data.result?.isError);assert.equal(f.reads.length,0);
});

test('malformed bodies, origins, methods and disabled configuration cannot reach a workspace',async t=>{
  const f=await fixture(t);const headers={'cf-access-jwt-assertion':await token()};const host=project('alpha').hostname;
  assert.equal((await call(f.port,host,rpc('tools/list'),{...headers,origin:'https://evil.example'})).status,403);
  assert.equal((await call(f.port,host,undefined,headers,'GET')).status,405);
  assert.equal((await call(f.port,host,rpc('tools/list'),headers,'POST','/other')).status,404);
  assert.equal((await call(f.port,host,'x'.repeat(40000),headers)).status,413);
  assert.equal((await call(f.port,host,'{',headers)).status,400);
  assert.equal((await call(f.port,host,[rpc('tools/list')],headers)).status,400);
  f.setConfig(null);assert.equal((await call(f.port,host,rpc('tools/list'),headers)).status,404);
  assert.equal(f.reads.length,0);
});

test('conversation projection excludes reasoning, request payloads and unrelated threads',()=>{
  const data={ready:true,mainId:'main',requests:[{secret:'request-secret'}],threads:[{id:'main',turns:[{id:'turn',items:[
    {type:'userMessage',content:[{type:'text',text:'Question'}]},
    {type:'reasoning',summary:['private reasoning']},{type:'agentMessage',text:'Answer'},
    {type:'commandExecution',command:'git status',aggregatedOutput:'raw-output-secret',exitCode:0},
  ]}]}]};
  const out=projectResult('conversation',data,{});const serialized=JSON.stringify(out);
  assert.match(serialized,/Question/);assert.match(serialized,/Answer/);
  for(const hidden of ['request-secret','private reasoning','raw-output-secret'])assert(!serialized.includes(hidden));
  assert.throws(()=>projectResult('conversation',data,{thread_id:'other'}),/not part/);
  assert.equal(projectResult('mailbox',[{ordinal:'42',body:'hello',token:'secret'}],{limit:1}).next_before,'42');
  assert(!JSON.stringify(projectResult('mailbox',[{token:'secret'}])).includes('secret'));
});

test('registry persists privately and connector gives each project only its own audience',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'structure-mcp-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'mcp.json');const config=registry();await writeMcpConfig(path,config);
  assert.equal((await stat(path)).mode&0o777,0o600);assert.deepEqual(await readMcpConfig(path),config);
  const ingress=connectorConfig(state,8000,'/private/credentials',config).ingress;
  assert.deepEqual(ingress.slice(0,3).map(r=>[r.hostname,r.originRequest.access.audTag]),[
    [project('alpha').hostname,['aud-alpha']],[project('beta').hostname,['aud-beta']],['*.app.example.com',['browser']]]);
  config.projects.beta.audience='aud-alpha';assert.throws(()=>validateTunnel(config,state),/distinct/);
  await writeFile(path,'{');await assert.rejects(readMcpConfig(path));
});

test('Cloudflare application is saved disabled before validation and refuses unmanaged ownership',async()=>{
  const config={...registry(),projects:{}};const saves=[];const settings={domain:state.domain,emails:['person@example.com']};
  let app,policies;
  const api={call:async(path,method,body)=>{if(method==='POST'){app={...body,id:'id-alpha',aud:'aud-alpha'};policies=body.policies;return app;}return app;},list:async()=>policies};
  const inv={apps:[],providerId:'google'};
  await enableMcpProject(api,'alpha',config,settings,inv,async c=>saves.push(JSON.parse(JSON.stringify(c))));
  assert.equal(saves[0].projects.alpha.enabled,false);assert.equal(saves[1].projects.alpha.enabled,true);
  assert.deepEqual(app.oauth_configuration,oauthConfiguration);
  policies=[{decision:'bypass',include:[{everyone:{}}]}];await assert.rejects(verifyMcpProject(api,'alpha',config.projects.alpha,config,'google'));
  assert.equal(knownMcpApp({...app,destinations:[{uri:'another.app.example.com'}]},config),false);
  await assert.rejects(enableMcpProject(api,'beta',config,settings,{...inv,apps:[{id:'unowned',domain:project('beta').hostname}]},async()=>{}),/will not be overwritten/);
});

test('automatic discovery provisions once, follows new projects and retains URLs across stops',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'structure-mcp-discovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'mcp.json');let live=['alpha'];const apps=[];let creates=0;
  const settings={domain:state.domain,zone:'example.com',emails:['person@example.com']};
  const api=new CloudflareAPI('secret',async(url,init)=>{
    const path=new URL(url).pathname.replace('/client/v4','');let result;
    if(path==='/zones')result=[{id:'zone',name:'example.com',account:{id:'account'}}];
    else if(path.endsWith('/access/organizations'))result={auth_domain:'team.cloudflareaccess.com'};
    else if(path.endsWith('/access/identity_providers'))result=[{id:'google',type:'google'}];
    else if(path.endsWith('/ssl/certificate_packs'))result=[{status:'active',hosts:['*.app.example.com']}];
    else if(path.endsWith('/dns_records'))result=[];
    else if(path.endsWith('/access/apps')&&init.method==='POST'){
      const body=JSON.parse(init.body);const name=body.domain.split('-mcp.')[0];result={...body,id:`id-${name}`,aud:`aud-${name}`};apps.push(result);creates++;
    }else if(path.endsWith('/access/apps'))result=apps;
    else {const app=apps.find(a=>path.includes('/apps/'+a.id));assert(app,`unexpected ${path}`);result=path.endsWith('/policies')?app.policies:app;}
    return new Response(JSON.stringify({success:true,result}));
  });
  const refresh=projectDiscovery(api,settings,state,dir,file,{live:async()=>live});
  await refresh();await refresh();assert.equal(creates,1);
  live.push('beta');await refresh();assert.equal(creates,2);
  live=[];await refresh();assert.equal(Object.keys((await readMcpConfig(file)).projects).length,2);
  live=['alpha'];await refresh();assert.equal(creates,2);
  await mkdir(join(dir,'gamma-mcp'));live.push('gamma');await assert.rejects(refresh(),/conflicts/);assert.equal(creates,2);
});

test('new project routes reload only cloudflared while the router remains available', {timeout:20000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'structure-mcp-reload-'));const apps=join(dir,'apps');await mkdir(apps);
  const log=join(dir,'starts.jsonl');const fake=join(dir,'cloudflared');
  await writeFile(fake,`#!/usr/bin/env node
const fs=require('node:fs');
const config=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--config')+1]));
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({pid:process.pid,ingress:config.ingress})+'\\n');
process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);
`,{mode:0o700});
  const abort=new AbortController();let outcome;
  t.after(async()=>{abort.abort();await outcome?.catch(()=>{});await rm(dir,{recursive:true,force:true});});
  let refreshed=false;
  outcome=runForeground(fake,dir,{...state,tunnelId:'test',tunnelSecret:'private'},apps,abort.signal,async()=>{
    if(!refreshed){await writeMcpConfig(join(dir,'mcp.json'),registry());refreshed=true;}
  });
  let rows=[];
  for(let i=0;i<150;i++){
    try{rows=(await readFile(log,'utf8')).trim().split('\n').map(s=>JSON.parse(s));}catch{}
    if(rows.length>=2)break;
    await new Promise(r=>setTimeout(r,75));
  }
  assert.equal(rows.length,2);
  assert.equal(rows[0].ingress[0].hostname,'*.app.example.com');
  assert.equal(rows[1].ingress[0].hostname,'alpha-mcp.app.example.com');
  assert.equal(rows[0].ingress[0].service,rows[1].ingress[0].service);
  assert.throws(()=>process.kill(rows[0].pid,0));
  const port=Number(new URL(rows[1].ingress[0].service).port);
  assert.equal((await call(port,project('alpha').hostname,rpc('tools/list'))).status,401);
  abort.abort();assert.equal(await outcome,130);assert.throws(()=>process.kill(rows[1].pid,0));
  await assert.rejects(call(port,project('alpha').hostname,rpc('tools/list')));
});

test('file tools retain project authentication and reject arbitrary execution parameters',async t=>{
  const f=await fixture(t),host=project('alpha').hostname,headers={'cf-access-jwt-assertion':await token()};
  for(const [name,args] of [['list_tree',{requests:[{path:'src'},{path:'tests'}]}],['read_file',{path:'README.md',tail_lines:2}],['search_files',{query:'TODO'}],['git_log',{}],['git_diff',{base:'HEAD'}]]){
    const denied=await call(f.port,host,rpc('tools/call',{name,arguments:args}),{'cf-access-jwt-assertion':await token('aud-beta')});assert.equal(denied.status,401);
    const good=await call(f.port,host,rpc('tools/call',{name,arguments:args}),headers);assert.equal(good.status,200);assert(!good.data.result.isError);
    assert.equal(f.reads.at(-1).name,'alpha');assert.equal(f.reads.at(-1).op,name);
    const before=f.reads.length;
    const bad=await call(f.port,host,rpc('tools/call',{name,arguments:{...args,command:'arbitrary',project:'beta'}}),headers);assert(bad.data.error||bad.data.result?.isError);assert.equal(f.reads.length,before);
  }
});

test('mailbox grants are scoped, revocable and independent of discovery', async t => {
  const { readMode, writeMode } = await import('../src/mcp/access.ts');
  const root = await mkdtemp(join(tmpdir(), 'mail-access-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const calls = [];
  const f = await fixture(t, {
    mode: p => readMode(root,p),
    mail: async (...args) => { calls.push(args); return {status:'queued'}; },
  });
  const a = f.config.projects.alpha;
  const invoke = async (method,params={},name='alpha') => {
    const p=f.config.projects[name];
    return call(f.port,p.hostname,rpc(method,params),{'cf-access-jwt-assertion':await token(p.audience)});
  };
  const args={recipient:'codex',body:'Review this',idempotency_key:'one'};
  const send = data => invoke('tools/call',{name:'send_message',arguments:data});
  assert.equal(await readMode(root,a),'read-only');
  await writeMode(root,a,'collaborator');
  assert.equal(await readMode(root,{...a,audience:'replacement'}),'disabled');
  const tools=(await invoke('tools/list')).data.result.tools;
  assert.equal(tools.length,14);
  assert.match(tools.find(t=>t.name==='send_message').description,/timer.*get_messages/);
  for (const name of ['send_message','reply_message','ack_messages']) {
    assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,false);
  }
  assert.equal((await invoke('tools/list',{},'beta')).data.result.tools.length,9);
  for(const invalid of [{sender:'claude'},{project:'beta'},{body:' '},{body:'😀'.repeat(5000)},{recipient:'../beta'}]){
    const response=await send({...args,...invalid});
    assert(response.data.error||response.data.result?.isError);
  }
  assert.equal(calls.length,0);
  assert.equal((await send(args)).data.result.isError,undefined);
  assert.deepEqual(calls,[['alpha','send_message',args]]);
  await writeMode(root,a,'read-only');
  const revoked=await send(args);
  assert(revoked.data.error||revoked.data.result?.isError);
  assert.equal(calls.length,1);
  await writeMode(root,a,'disabled');
  assert.equal((await invoke('tools/list')).status,404);
  assert.equal((await invoke('tools/call',{name:'get_mailbox',arguments:{}})).status,404);
});
