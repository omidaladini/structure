// Real gateway with a synthetic signing authority; no real Google credentials.
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const dir=await mkdtemp(join(tmpdir(),'structure-access-test-'));
const {mkdir}=await import('node:fs/promises');await mkdir(join(dir,'structure-web'));
const config={hostname:'test.app.example.com',issuer:'https://test-team.cloudflareaccess.com',audience:'test-app',emails:['person@example.com']};
await writeFile(join(dir,'structure-web/cloudflare-access.json'),JSON.stringify(config));
const {privateKey,publicKey}=await generateKeyPair('RS256');
await writeFile(join(dir,'keys.json'),JSON.stringify({keys:[{...await exportJWK(publicKey),kid:'test',alg:'RS256'}]}));
await writeFile(join(dir,'fetch.mjs'),`import {readFile} from 'node:fs/promises';const original=globalThis.fetch;globalThis.fetch=async(url,options)=>String(url)==='${config.issuer}/cdn-cgi/access/certs'?new Response(await readFile(${JSON.stringify(join(dir,'keys.json'))},'utf8'),{status:200,headers:{'content-type':'application/json'}}):original(url,options);`);
let calls=0,monitorCalls=0;const engine=http.createServer((req,res)=>{if(req.url==='/events'){monitorCalls++;assert.equal(req.method,'GET');res.setHeader('content-type','text/event-stream');res.end('event: snapshot\ndata: '+JSON.stringify({trace:{version:2},padding:'x'.repeat(2_000_000)})+'\n\nevent: native\ndata: {"tail":true}\n\n');return;}calls++;res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true}));});
await new Promise(r=>engine.listen(join(dir,'engine.sock'),r));
const portProbe=http.createServer();await new Promise(r=>portProbe.listen(0,'127.0.0.1',r));const port=portProbe.address().port;await new Promise(r=>portProbe.close(r));
const gateway=spawn(process.execPath,['--import',join(dir,'fetch.mjs'),new URL('../dist/web-server.mjs',import.meta.url).pathname],{env:{...process.env,CODEX_HOME:dir,STRUCTURE_CODEX_SOCKET:join(dir,'engine.sock'),STRUCTURE_WEB_HOST:'127.0.0.1',STRUCTURE_WEB_PORT:String(port)},stdio:['ignore','ignore','inherit']});
// node:http preserves Host; Node fetch can replace it with the URL authority.
function request(url, options={}) {
 return new Promise((resolve,reject)=>{
  const req=http.request(url,{method:options.method||'GET',headers:options.headers},res=>{
   res.resume();res.on('end',()=>resolve({status:res.statusCode,ok:res.statusCode>=200&&res.statusCode<300,headers:{get:name=>{const value=res.headers[name.toLowerCase()];return Array.isArray(value)?value[0]:value;}}}));
  });req.on('error',reject);req.end(options.body);
 });
}
const url=`http://127.0.0.1:${port}/codex/api/`;
const headers={host:config.hostname,'x-forwarded-proto':'https'};
const now=Math.floor(Date.now()/1000);
const token=await new SignJWT({email:'person@example.com',type:'app'}).setProtectedHeader({alg:'RS256',kid:'test'}).setIssuer(config.issuer).setAudience(config.audience).setSubject('user').setIssuedAt(now).setExpirationTime(now+120).sign(privateKey);
try{
 for(let i=0;i<100;i++){try{if((await request(url+'auth')).ok)break}catch{}await sleep(50)}
 assert.equal((await request(url+'state')).status,401,'direct local access opened without authentication');
 for(const endpoint of ['history','activity','item'])assert.equal((await request(url+endpoint,{method:'POST',headers:{'x-structure-request':'1'},body:'{}'})).status,401);
 const key=(await readFile(join(dir,'structure-web/access-key'),'utf8')).trim();
 const login=await request(url+'login',{method:'POST',headers:{'x-structure-request':'1','content-type':'application/json'},body:JSON.stringify({key})});
 assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await request(url+'state',{headers:{cookie}})).status,200,'local fallback broken');
 assert.equal((await request(url+'state',{headers:{...headers,cookie}})).status,401,'local secret cookie bypassed public Google login');
 assert.equal((await request(url+'state',{headers:{...headers,'cf-access-authenticated-user-email':'person@example.com','cf-access-jwt-assertion':'forged'}})).status,401);
 const verified={...headers,'cf-access-jwt-assertion':token};
 assert.equal((await request(url+'state',{headers:verified})).status,200,'valid Google identity did not open plain URL');
 assert.equal((await request(url+'login',{method:'POST',headers:{...headers,'x-structure-request':'1'},body:JSON.stringify({key})})).status,401,'public secret-key login still allowed');
 assert.equal((await request(url+'send',{method:'POST',headers:{...verified,'x-structure-request':'1',origin:'https://evil.example'},body:'{}'})).status,403);
 assert.equal((await request(url+'send',{method:'POST',headers:{...verified,'x-structure-request':'1',origin:'https://'+config.hostname},body:'{}'})).status,200);
 // Re-read allowlist changes without a gateway restart.
 await writeFile(join(dir,'structure-web/cloudflare-access.json'),JSON.stringify({...config,emails:['someone-else@example.com']}));
 assert.equal((await request(url+'state',{headers:verified})).status,401);
 assert.equal(calls,3,'rejected requests reached engine');assert.equal(monitorCalls,1,'compatibility probe did not retire for a modern engine');
 const large=await new Promise((resolve,reject)=>{let done=false;const req=http.get(url+'events',{headers:{cookie}},res=>{let text='';res.setEncoding('utf8');res.on('data',chunk=>{text+=chunk;if(text.includes('data: {\"tail\":true}')){done=true;resolve(text);req.destroy();}});res.on('error',e=>{if(!done)reject(e);});});req.on('error',e=>{if(!done)reject(e);});});
 assert(!large.includes('x'.repeat(1000))&&large.includes('data: {"tail":true}'),'browser feed should project a small snapshot and retain later events');
 console.log('PASS gateway: plain Google-authenticated URL, local auth retained, cookie/header forgery rejected, same-origin mutations, live allowlist changes');
}finally{gateway.kill();await new Promise(r=>gateway.once('exit',r));await new Promise(r=>engine.close(r));await rm(dir,{recursive:true,force:true});}
