import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tsImport } from 'tsx/esm/api';

const {startRouter, appRoutes} = await tsImport('../src/tunnel/router.ts', import.meta.url);
const {getPortForApp, buildDockerArgs} = await tsImport('../src/docker.ts', import.meta.url);
const {CloudflareAPI, inspectCloudflare, provision, verifyAccess, dnsChanges} = await tsImport('../src/tunnel/cloudflare.ts', import.meta.url);
const {tunnelConfig} = await tsImport('../src/tunnel/config.ts', import.meta.url);
const {verifiedExecutable, RELEASES} = await tsImport('../src/tunnel/binary.ts', import.meta.url);
const {parseYaml} = await tsImport('../src/config.ts', import.meta.url);
const config = {domain:'app.example.com', zone:'example.com', emails:['person@example.com'], name:'structure-test'};
const baseConfig = {apps_dir:'/tmp/apps', libs_dir:'/tmp/libs', docker_image:'structure:latest', remote_control:false};

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'structure-tunnel-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

function http(port, host, path = '/', body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({hostname:'127.0.0.1', port, path, method:body ? 'POST' : 'GET', headers:{host, ...headers}}, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
      res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body:text}));
    });
    req.on('error', reject); req.end(body);
  });
}

test('global tunnel configuration is explicit and existing YAML settings stay compatible', () => {
  assert.throws(() => tunnelConfig(baseConfig), /global section/);
  const parsed = parseYaml('remote_control: false\ncloudflare:\n  zone: "example.com"\n  domain: app.example.com\n  allowed_emails: person@example.com, friend@example.com\n');
  assert.equal(parsed.remote_control, false);
  assert.deepEqual(tunnelConfig({...baseConfig, ...parsed}).emails, ['friend@example.com','person@example.com']);
  assert.throws(() => tunnelConfig({...baseConfig, cloudflare:{zone:'example.com',domain:'evil.is',allowed_emails:'*@gmail.com'}}), /subdomain/);
  const args = buildDockerArgs('test','/tmp/app',[],'/tmp/libs',{packageJson:'/tmp/package.json',pnpmWorkspace:'/tmp/pnpm-workspace.yaml'},8123,'image',true,undefined,true);
  assert(args.includes('127.0.0.1:8123:3000'));
});

test('live router recognizes directories, proxies streaming HTTP, and rejects arbitrary origins', async t => {
  const dir = await directory(t);
  const router = await startRouter(dir, config.domain);
  t.after(() => router.close());
  assert.equal((await http(router.port, 'new-app.app.example.com')).status, 404);
  await mkdir(join(dir, 'new-app'));
  assert.equal((await http(router.port, 'new-app.app.example.com')).status, 502);
  const origin = createServer((req,res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => res.end(JSON.stringify({body, path:req.url, host:req.headers.host, proto:req.headers['x-forwarded-proto'], leaked:req.headers['x-remove-me']})));
  });
  await new Promise((resolve,reject) => { origin.once('error',reject); origin.listen(getPortForApp('new-app'),'127.0.0.1',resolve); });
  t.after(() => new Promise(resolve => {origin.close(resolve); origin.closeAllConnections();}));
  const response = await http(router.port, 'new-app.app.example.com', '/api?q=one', 'posted content', {connection:'keep-alive, x-remove-me','x-remove-me':'secret'});
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {body:'posted content',path:'/api?q=one',host:'new-app.app.example.com',proto:'https'});
  for (const host of ['new-app.app.example.com.evil.test','127.0.0.1','../new-app.app.example.com','nested.new-app.app.example.com','unknown.app.example.com']) {
    assert.equal((await http(router.port, host)).status, 404);
  }
  assert.equal((await http(router.port, 'new-app.app.example.com','http://example.com/')).status,400);
  await symlink(join(dir,'new-app'), join(dir,'linked-app'));
  assert.equal((await http(router.port,'linked-app.app.example.com')).status,404);
  await rm(join(dir,'new-app'),{recursive:true});
  assert.equal((await http(router.port,'new-app.app.example.com')).status,404);
});

test('colliding stable ports cannot send one app hostname into another app', async t => {
  const dir = await directory(t);
  const seen = new Map();
  let names;
  for (let i=0;i<1001;i++) {
    const name = `collision-${i}`, port = getPortForApp(name);
    if (seen.has(port)) {names=[seen.get(port),name];break;}
    seen.set(port,name);
  }
  assert(names);
  const router = await startRouter(dir,config.domain);
  t.after(() => router.close());
  for(const name of names) await mkdir(join(dir,name));
  await assert.rejects(appRoutes(dir),/Stable port collision/);
  assert.equal((await http(router.port,`${names[0]}.${config.domain}`)).status,503);
});

test('WebSocket upgrades preserve bytes in both directions and close with the router', async t => {
  const dir = await directory(t);
  await mkdir(join(dir,'websocket-test'));
  const peers = new Set();
  const origin = createServer();
  origin.on('upgrade',(req,socket,head) => {
    peers.add(socket);socket.on('close',()=>peers.delete(socket));socket.on('error',()=>{});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: test\r\n\r\n');
    if(head.length)socket.write(head);
    socket.pipe(socket);
  });
  await new Promise((resolve,reject)=>{origin.once('error',reject);origin.listen(getPortForApp('websocket-test'),'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>{for(const peer of peers)peer.destroy();origin.close(resolve);}));
  const router = await startRouter(dir,config.domain);
  t.after(()=>router.close());
  const socket = connect(router.port,'127.0.0.1');
  t.after(()=>socket.destroy());
  await once(socket,'connect');
  let received='';
  socket.on('data',data=>received+=data.toString());
  socket.write(`GET /hmr HTTP/1.1\r\nHost: websocket-test.${config.domain}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfirst-bytes`);
  await waitFor(()=>received.includes('first-bytes'));
  assert.match(received,/101 Switching Protocols/);
  socket.write('second-bytes');
  await waitFor(()=>received.includes('second-bytes'));
  const closed=once(socket,'close');
  await router.close();
  await closed;
});

async function waitFor(check) {
  const end=Date.now()+7000;
  while(!check()) {
    if(Date.now()>end)throw new Error('Timed out waiting for test condition');
    await new Promise(resolve=>setTimeout(resolve,15));
  }
}

function cloudflareFixture() {
  const calls=[];
  const db={
    providers:[{id:'google-1',type:'google'}], certificates:[{status:'active',hosts:['*.app.example.com']}],
    apps:[], policies:[], records:[], tunnels:[], customCertificates:[],
  };
  const fetcher=async (url,init) => {
    const path=new URL(url).pathname.replace('/client/v4','');
    const method=init.method;
    const body=init.body?JSON.parse(init.body):undefined;
    calls.push({path,method,body});
    let result;
    if(path==='/zones') result=[{id:'zone',name:'example.com',account:{id:'account'}}];
    else if(path.endsWith('/access/organizations'))result={auth_domain:'test-team.cloudflareaccess.com'};
    else if(path.endsWith('/access/identity_providers'))result=db.providers;
    else if(path.endsWith('/ssl/certificate_packs'))result=db.certificates;
    else if(path.endsWith('/custom_certificates'))result=db.customCertificates;
    else if(path.endsWith('/cfd_tunnel')) {
      if(method==='GET') result=db.tunnels;
      else {result={...body,id:'00000000-0000-4000-8000-000000000001'};db.tunnels.push(result);}
    } else if(path.includes('/access/apps')) {
      if(path.includes('/policies')) {
        if(method==='GET')result=db.policies;
        else {result={...body,id:'policy'};db.policies=[result];}
      } else if(method==='GET') result=path.endsWith('/apps')?db.apps:db.apps[0];
      else {result={...body,id:'access',aud:'a'.repeat(64)};db.apps=[result];if(body.policies)db.policies=body.policies.map((p,i)=>({...p,id:'inline-'+i,reusable:false}));}
    } else if(path.includes('/dns_records')) {
      if(method==='GET')result=db.records;
      else if(method==='PATCH') {const record=db.records.find(r=>path.endsWith('/'+r.id));Object.assign(record,body);result=record;}
      else {result={...body,id:'dns-'+db.records.length};db.records.push(result);}
    } else throw new Error(`Unexpected test API call ${method} ${path}`);
    return new Response(JSON.stringify({success:true,result}),{status:200});
  };
  return {db,calls,api:new CloudflareAPI('do-not-log-this-secret',fetcher)};
}

test('setup is repeatable, requires Google, and verifies Access before publishing DNS', async () => {
  const {db,calls,api}=cloudflareFixture();
  let state;
  const save=async value=>{state=structuredClone(value);};
  await provision(api,config,await inspectCloudflare(api,config),state,save);
  assert(state.ready);
  assert.equal(db.records[0].name,'*.app.example.com');
  assert.deepEqual(db.policies[0].include,[{email:{email:'person@example.com'}}]);
  assert.deepEqual(db.policies[0].require,[{login_method:{id:'google-1'}}]);
  const publish=calls.findIndex(c=>c.path.endsWith('/dns_records')&&c.method==='POST');
  const verify=calls.findIndex(c=>c.path.endsWith('/access/apps/access')&&c.method==='GET');
  assert(verify>=0&&verify<publish);
  await provision(api,config,await inspectCloudflare(api,config),state,save);
  assert.equal(db.tunnels.length,1);assert.equal(db.apps.length,1);assert.equal(db.records.length,1);
  db.policies.push({decision:'bypass',include:[{everyone:{}}]});
  await assert.rejects(verifyAccess(api,config,state,'google-1'),/differs/);
});

test('policy conflicts leave state and remote resources untouched; explicit reconciliation preserves reusable policies', async () => {
  const {api,db,calls}=cloudflareFixture();
  let state;
  const save=async value=>{state=structuredClone(value);};
  await provision(api,config,await inspectCloudflare(api,config),state,save);
  const reusable={id:'shared-policy',name:'Alex allowlist',decision:'allow',include:[{email:{email:'person@example.com'}}],require:[],exclude:[],reusable:true};
  db.policies=[reusable];
  const inventory=await inspectCloudflare(api,config);
  calls.length=0;
  const before=structuredClone(state);
  let saves=0;
  await assert.rejects(provision(api,config,inventory,state,async()=>{saves++;}),/--reconcile-access/);
  assert.equal(saves,0);
  assert.deepEqual(state,before);
  assert(calls.every(c=>c.method==='GET'));

  // Reproduce the old failed-setup state; recovery must retain the same tunnel.
  state={...state,ready:false};
  calls.length=0;
  await provision(api,config,inventory,state,save,false,true);
  assert(state.ready);
  assert.equal(state.tunnelId,before.tunnelId);
  assert.equal(state.accessId,before.accessId);
  assert.equal(db.tunnels.length,1);
  assert.deepEqual(reusable.require,[]);
  assert(calls.every(c=>!c.path.startsWith('/accounts/account/access/policies')&&c.method!=='DELETE'));
  assert.equal(db.policies.length,1);
  assert.equal(db.policies[0].name,'Structure Google allowlist');
  assert.deepEqual(db.policies[0].include,reusable.include);
  assert.deepEqual(db.policies[0].require,[{login_method:{id:'google-1'}}]);
  await verifyAccess(api,config,state,'google-1');
  await provision(api,config,await inspectCloudflare(api,config),state,save);
  await verifyAccess(api,config,state,'google-1');
});

test('setup blocks missing prerequisites and foreign DNS before remote mutations', async () => {
  for(const prerequisite of ['providers','certificates']) {
    const {api,db,calls}=cloudflareFixture();db[prerequisite]=[];
    await assert.rejects(inspectCloudflare(api,config),/Google|certificate/);
    assert(calls.every(c=>c.method==='GET'));
  }
  const {api,db,calls}=cloudflareFixture();
  db.records=[{id:'existing',name:'sample-app.app.example.com',type:'CNAME',content:'existing.ngrok-cname.com'}];
  const inventory=await inspectCloudflare(api,config);
  await assert.rejects(provision(api,config,inventory,undefined,async()=>{}),/migrate-ngrok/);
  assert(calls.every(c=>c.method==='GET'));
  assert.throws(()=>dnsChanges(config,[{...db.records[0],content:'unrelated.example.com'}],undefined,true),/unrelated DNS/);
  let state;
  await provision(api,config,inventory,undefined,async s=>{state=s;},true);
  assert.equal(db.records.find(r=>r.id==='existing').content,`${state.tunnelId}.cfargotunnel.com`);
});

test('API errors redact payloads, including echoed credentials', async () => {
  const api=new CloudflareAPI('private-token',async()=>new Response(JSON.stringify({success:false,errors:[{code:1000,message:'private-token'}]}),{status:403}));
  await assert.rejects(api.call('/zones'),error=>/403/.test(error.message)&&!error.message.includes('private-token'));
});

test('custom wildcard certificates are recognized; expired ones are rejected', async () => {
  const {api,db}=cloudflareFixture();
  db.certificates=[];
  db.customCertificates=[{status:'active',hosts:['*.app.example.com'],expires_on:'2999-01-01T00:00:00Z'}];
  await inspectCloudflare(api,config);
  db.customCertificates[0].expires_on='2000-01-01T00:00:00Z';
  await assert.rejects(inspectCloudflare(api,config),/active Cloudflare edge certificate/);
});

test('connector archives are verified and macOS extraction needs no system tools', () => {
  assert.deepEqual(Object.keys(RELEASES).sort(),['darwin-arm64','darwin-x64','linux-arm64','linux-x64']);
  assert.throws(()=>verifiedExecutable(Buffer.from('tampered'),RELEASES['linux-x64']),/checksum/);
  const content=Buffer.from('executable bytes');
  const tar=Buffer.alloc(2048);tar.write('cloudflared');tar.write(content.length.toString(8).padStart(11,'0'),124);tar[156]=48;content.copy(tar,512);
  const archive=gzipSync(tar),release={asset:'cloudflared-darwin-arm64.tgz',sha256:createHash('sha256').update(archive).digest('hex')};
  assert.deepEqual(verifiedExecutable(archive,release),content);
});

test('foreground interruption reaps the connector, closes its router, and removes temporary credentials', {timeout:20000}, async t => {
  const dir=await directory(t);
  const apps=join(dir,'apps');await mkdir(apps);await mkdir(join(apps,'foreground-test'));
  const fake=join(dir,'fake-cloudflared');
  await writeFile(fake,`#!/usr/bin/env node
const fs=require('fs'),http=require('http');
if(process.env.CLOUDFLARE_API_TOKEN)throw Error('API credential leaked');
const config=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--config')+1]));
if((fs.statSync(config['credentials-file']).mode&511)!==384)throw Error('Unsafe credential mode');
const url=new URL(config.ingress[0].service);
http.get(url,{headers:{host:'foreground-test.app.example.com'}},res=>{res.resume();res.on('end',()=>console.log('READY '+process.pid+' '+url.port));});
process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);
`,{mode:0o700});
  const wrapper=join(dir,'wrapper.mjs');
  const module=resolve(import.meta.dirname,'../src/tunnel/runtime.ts');
  await writeFile(wrapper,`import {runForeground} from ${JSON.stringify(module)};
const abort=new AbortController();process.on('SIGINT',()=>abort.abort());
process.exitCode=await runForeground(${JSON.stringify(fake)},${JSON.stringify(dir)},${JSON.stringify({domain:config.domain,teamName:'team',tunnelId:'test',tunnelSecret:'fake-secret',accountId:'test',audience:'test'})},${JSON.stringify(apps)},abort.signal);
`);
  const child=spawn(process.execPath,['--import',resolve(import.meta.dirname,'../node_modules/tsx/dist/loader.mjs'),wrapper],{stdio:['ignore','pipe','pipe'],env:{...process.env,CLOUDFLARE_API_TOKEN:'private-token'}});
  t.after(()=>child.kill('SIGKILL'));
  let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);
  const exited=once(child,'exit');
  await waitFor(()=>/READY \d+ \d+/.test(output));
  const [,pid,port]=/READY (\d+) (\d+)/.exec(output);
  child.kill('SIGINT');
  const [code]=await exited;
  assert.equal(code,130,output);
  assert.throws(()=>process.kill(Number(pid),0),{code:'ESRCH'});
  await assert.rejects(http(Number(port),'foreground-test.app.example.com'),/ECONNREFUSED/);
  assert(!(await readdir(dir)).some(name=>name.startsWith('runtime-')));
});


test('Codex chat routes separately while preserving the app site and request path', async t => {
  const dir = await directory(t), name = 'web-route-test';
  await mkdir(join(dir, name));
  for (const [offset, label] of [[0, 'app'], [10000, 'chat']]) {
    const origin = createServer((req, res) => res.end(label + ':' + req.url));
    await new Promise((resolve, reject) => { origin.once('error', reject); origin.listen(getPortForApp(name) + offset, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => { origin.close(resolve); origin.closeAllConnections(); }));
  }
  const router = await startRouter(dir, config.domain); t.after(() => router.close());
  for (const path of ['/codex', '/codex?from=phone', '/codex/', '/codex/api/events'])
    assert.equal((await http(router.port, `${name}.${config.domain}`, path)).body, 'chat:' + path);
  for (const path of ['/', '/api', '/codex-other'])
    assert.equal((await http(router.port, `${name}.${config.domain}`, path)).body, 'app:' + path);
});
