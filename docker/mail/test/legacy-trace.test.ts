import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {LegacyTrace,encodeEvent,sseFrames,eventFrame} from '../src/web/legacy-trace.js';
const until=async(fn:()=>boolean)=>{for(let n=0;n<100;n++){if(fn())return;await sleep(20);}throw Error('Timed out');};
test('SSE framing forwards whole frames despite arbitrary boundaries and ignores heartbeats',()=>{
 const result:any[]=[];const parse=sseFrames(f=>result.push(eventFrame(f)));
 const text=encodeEvent('native',{text:'hello 世界'})+': heartbeat\n\n'+encodeEvent('main',{mainId:'a'});
 for(const c of text)parse(c);
 assert.deepEqual(result,[{type:'native',data:{text:'hello 世界'}},null,{type:'main',data:{mainId:'a'}}]);
});
test('legacy gateway records native spans using GET only, persists gaps, and retires on a modern engine',async()=>{
 const root=await mkdtemp(join(tmpdir(),'trace-compat-')),socket=join(root,'engine.sock'),file=join(root,'trace.json');
 const connections=new Set<http.ServerResponse>(),methods:string[]=[],events:any[]=[];
 let state:any={mainId:'main',ready:true,threads:[{id:'main',status:{type:'active'},turns:[{id:'turn',status:'inProgress',items:[]}]}],requests:[],activity:{version:1,at:Date.now(),rows:[]}};
 const engine=http.createServer((req,res)=>{methods.push(req.method+' '+req.url);if(req.url==='/events'){res.setHeader('content-type','text/event-stream');connections.add(res);res.on('close',()=>connections.delete(res));res.write(encodeEvent('snapshot',state));}else res.end(JSON.stringify(state));});
 await new Promise<void>(r=>engine.listen(socket,r));
 let recorder=new LegacyTrace(socket,file);recorder.listen((type,data)=>events.push({type,data}));
 try{
  await recorder.start();await until(()=>connections.size===1);
  const at=Date.now();for(const c of connections)c.write(encodeEvent('native',{method:'item/started',params:{threadId:'main',turnId:'turn',startedAtMs:at,item:{id:'tool',type:'commandExecution',command:'sleep 3',status:'inProgress'}}}));
  await until(()=>events.some(e=>e.data.spans?.some((s:any)=>s.kind==='shellCommand')));
  assert.equal(recorder.decorate(state).trace.spans.find((s:any)=>s.kind==='shellCommand').start,at);
  await sleep(1100);assert(methods.includes('GET /state'));assert(methods.every(m=>m==='GET /events'||m==='GET /state'));
  await recorder.stop();const saved=JSON.parse(await readFile(file,'utf8'));assert(saved.spans.some((s:any)=>s.metadata.gap));
  state.threads[0].turns[0].items=[{id:'tool',type:'commandExecution',command:'sleep 3',status:'inProgress'}];
  recorder=new LegacyTrace(socket,file);await recorder.start();await until(()=>connections.size===1);await sleep(40);
  const restored=recorder.decorate(state).trace.spans.filter((s:any)=>s.kind==='shellCommand');assert.equal(restored.length,2);assert.equal(restored[1].end,null);
  const native={...state,trace:{version:2,runId:'main',spans:[]}};
  for(const c of connections)c.write(encodeEvent('snapshot',native));await until(()=>connections.size===0);
  const before=methods.length;await sleep(1150);assert.equal(methods.length,before);assert.equal(recorder.decorate(native),native);
 }finally{await recorder.stop();for(const c of connections)c.destroy();await new Promise<void>(r=>engine.close(()=>r()));await rm(root,{recursive:true,force:true});}
});

test('a cut-off modern snapshot retires legacy retries after one passive state probe',async()=>{
 const root=await mkdtemp(join(tmpdir(),'trace-cutoff-')),socket=join(root,'engine.sock');let streams=0,reads=0;
 const engine=http.createServer((req,res)=>{if(req.url==='/events'){streams++;res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: snapshot\ndata: {');setTimeout(()=>res.destroy(),10);}else{reads++;res.end(JSON.stringify({trace:{version:2},threads:[]}));}});
 await new Promise<void>(r=>engine.listen(socket,r));const recorder=new LegacyTrace(socket,join(root,'trace.json'));
 try{await recorder.start();await until(()=>reads===1);await sleep(1100);assert.equal(streams,1);assert.equal(reads,1);}
 finally{await recorder.stop();engine.closeAllConnections();await new Promise<void>(r=>engine.close(()=>r()));await rm(root,{recursive:true,force:true});}
});
