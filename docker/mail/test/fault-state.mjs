// Disposable probe only: reject the next idle report after a wake, without
// modifying the real daemon or delivering a message to any production agent.
import fs from 'node:fs';
import http from 'node:http';
const dir='/tmp/'+fs.readdirSync('/tmp').find(x=>x.startsWith('structure-mail-'));
const file=fs.readdirSync(dir).filter(x=>x.startsWith('agent-')).map(x=>dir+'/'+x+'/context.json').find(f=>JSON.parse(fs.readFileSync(f)).agent==='claude');
const ctx=JSON.parse(fs.readFileSync(file));
const socket='/tmp/mail-state-fault.sock';
let failed=false;
http.createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 const call=JSON.parse(body);
 if(!failed&&call.op==='state'&&call.args.state==='idle'){
  failed=true;fs.writeFileSync('/tmp/mail-stop-failed','yes');res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({error:'Synthetic unavailable service during Stop'}));return;
 }
 const next=http.request({socketPath:ctx.socket,path:'/rpc',method:'POST',headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
 next.on('error',()=>{res.writeHead(503);res.end('{"error":"probe proxy failed"}');});next.end(body);
}).listen(socket,()=>{fs.chmodSync(socket,0o666);fs.writeFileSync(file,JSON.stringify({...ctx,socket}));fs.writeFileSync('/tmp/mail-fault-ready','yes');});
