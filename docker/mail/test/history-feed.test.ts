import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {BrowserFeed} from '../src/web/browser-feed.js';
import {HistoryFeed} from '../src/web/history-feed.js';
import {HistoryCache} from '../src/web/history-cache.js';
test('legacy fallback projects small updates, defers trace, and scopes cached history',async()=>{
 const root=await mkdtemp(join(tmpdir(),'history-feed-')),socket=join(root,'engine.sock');
 let state:any={mainId:'main',ready:true,threads:[{id:'main',turns:[{id:'turn',status:'inProgress',items:[{id:'tool',type:'commandExecution',command:'test',aggregatedOutput:'x'.repeat(2_000_000)},{id:'a',type:'agentMessage',text:'hello'}]}]},{id:'child',parentThreadId:'main',turns:[]}],cursors:{},requests:[],trace:{version:2,padding:'z'.repeat(1_000_000)}};
 const engine=http.createServer((req,res)=>{if(req.url==='/events'){res.write('event: snapshot\ndata: {');setTimeout(()=>res.destroy(),5);}else res.end(JSON.stringify(state));});
 await new Promise<void>(r=>engine.listen(socket,r));
 const cache=new HistoryCache(':memory:',async()=>{throw Error('unexpected history read');});
 const feed=new HistoryFeed(new BrowserFeed(socket,d=>d,30),cache),events:any[]=[],activity:any[]=[];
 const wait=async(fn:()=>boolean)=>{for(let i=0;i<100;i++){if(fn())return;await sleep(20);}throw Error('Timed out');};
 let off=()=>{},offActivity=()=>{};
 try{
  off=feed.subscribe((type,data)=>events.push([type,data]));await wait(()=>events.length>0);
  assert.equal(events[0][0],'snapshot');assert.equal(events[0][1].trace,undefined);assert(JSON.stringify(events[0]).length<3000);
  assert.equal(feed.allowed('child'),'child');assert.throws(()=>feed.allowed('elsewhere'),/Unknown/);
  state=structuredClone(state);state.threads[0].turns[0].items[1].text='changed';
  await wait(()=>events.some(([type,data])=>type==='threadPatch'&&data.turns[0]?.items.some((i:any)=>i.text==='changed')));
  assert(JSON.stringify(events).length<6000);assert(!JSON.stringify(events).includes('x'.repeat(1000)));
  offActivity=feed.subscribe((type,data)=>activity.push([type,data]),true);assert.equal(activity[0][0],'traceSnapshot');assert(activity[0][1].padding.length===1_000_000);
  state={...state,mainId:'new',threads:[...state.threads,{id:'new',turns:[]}]};await wait(()=>events.filter(([type])=>type==='snapshot').length>1);
  assert.throws(()=>feed.allowed('main'),/Unknown/);assert.throws(()=>feed.allowed('child'),/Unknown/);
 }finally{off();offActivity();feed.stop();cache.close();engine.closeAllConnections();await new Promise<void>(r=>engine.close(()=>r()));await rm(root,{recursive:true,force:true});}
});
