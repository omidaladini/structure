import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {BrowserFeed,stateChanges} from '../src/web/browser-feed.js';
const state=()=>({mainId:'main',ready:true,threads:[{id:'main',turns:[{id:'turn',status:'inProgress',items:[{id:'large',type:'commandExecution',aggregatedOutput:'x'.repeat(2_000_000)},{id:'small',type:'agentMessage',text:'a'}]}]}],cursors:{},requests:[],trace:{version:2,runId:'main',at:1,revision:1,spans:[],agents:[],turns:[],dropped:0}});
test('fallback sends changed items and trace removals without replaying old output',()=>{
 const before=state(),after=state();after.threads[0].turns[0].items[1].text='b';after.trace.at=2;
 const changes=stateChanges(before,after);assert.equal(changes.length,1);assert.equal(changes[0][0],'threadPatch');
 assert.equal(changes[0][1].turns[0].items.length,1);assert.deepEqual(changes[0][1].turns[0].itemOrder,['large','small']);assert(JSON.stringify(changes).length<500);
 assert.deepEqual(stateChanges(after,structuredClone(after)),[]);
 const a:any=state(),b:any=state();a.trace.spans=[{id:'gone'}];b.requests=[{id:'question'}];
 const events=stateChanges(a,b);assert(events.some(([type,d])=>type==='trace'&&d.removed.includes('gone')));assert(events.some(([type])=>type==='request'));
});
test('truncated initial SSE falls back to one shared passive cache poll and stops without viewers',async()=>{
 const root=await mkdtemp(join(tmpdir(),'browser-feed-')),socket=join(root,'engine.sock');let current=state(),reads=0,streams=0;
 const engine=http.createServer((req,res)=>{assert.equal(req.method,'GET');if(req.url==='/events'){streams++;res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: snapshot\ndata: {');setTimeout(()=>res.destroy(),10);}else{reads++;res.end(JSON.stringify(current));}});
 await new Promise<void>(r=>engine.listen(socket,r));const feed=new BrowserFeed(socket,d=>d,50);const events:any[]=[],other:any[]=[];
 const wait=async(fn:()=>boolean)=>{for(let i=0;i<100;i++){if(fn())return;await sleep(20);}throw Error('Timed out');};
 let off=()=>{},off2=()=>{};
 try{
  off=feed.subscribe((type,data)=>events.push([type,data]));await wait(()=>events.some(([type])=>type==='snapshot'));
  off2=feed.subscribe((type,data)=>other.push([type,data]));await wait(()=>other.some(([type])=>type==='snapshot'));assert.equal(streams,1);
  current=structuredClone(current);current.threads[0].turns[0].items[1].text='changed';await wait(()=>events.some(([type])=>type==='threadPatch'));
  assert(events.filter(([type])=>type==='snapshot').length===1);off();off2();await sleep(100);const count=reads;await sleep(120);assert.equal(reads,count);
 }finally{off();off2();feed.stop();engine.closeAllConnections();await new Promise<void>(r=>engine.close(()=>r()));await rm(root,{recursive:true,force:true});}
});

test('additional native viewers receive updated cached state without another engine request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'browser-feed-native-')),socket=join(root,'engine.sock');let calls=0,response:http.ServerResponse|undefined;
 const engine=http.createServer((req,res)=>{calls++;assert.equal(req.url,'/events');response=res;res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: snapshot\ndata: '+JSON.stringify(state())+'\n\n');});
 await new Promise<void>(r=>engine.listen(socket,r));const feed=new BrowserFeed(socket,d=>d);const events:any[]=[],other:any[]=[];let off=()=>{},off2=()=>{};
 const wait=async(fn:()=>boolean)=>{for(let i=0;i<100;i++){if(fn())return;await sleep(10);}throw Error('Timed out');};
 try{
  off=feed.subscribe((type,data)=>events.push([type,data]));await wait(()=>events.length>0);
  response!.write('event: native\ndata: '+JSON.stringify({method:'item/agentMessage/delta',params:{threadId:'main',turnId:'turn',itemId:'small',delta:'b'}})+'\n\n');await wait(()=>events.length>1);
  off2=feed.subscribe((type,data)=>other.push([type,data]));assert.equal(other[0][0],'snapshot');assert.equal(other[0][1].threads[0].turns[0].items[1].text,'ab');assert.equal(calls,1);
 }finally{off();off2();feed.stop();engine.closeAllConnections();await new Promise<void>(r=>engine.close(()=>r()));await rm(root,{recursive:true,force:true});}
});
