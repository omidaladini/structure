import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {HistoryCache,HISTORY_PAGE_SIZE} from '../src/web/history-cache.js';
const turn=(n:number)=>({id:'turn-'+n,status:'completed',items:[{id:'u-'+n,type:'userMessage',content:[{type:'text',text:'Question '+n}]},{id:'tool-'+n,type:'commandExecution',command:'test',aggregatedOutput:'x'.repeat(200_000),status:'completed'},{id:'a-'+n,type:'agentMessage',text:'Answer '+n}]});
const thread=(from:number,to:number)=>({id:'main',turns:Array.from({length:to-from},(_,i)=>turn(from+i))});
const ids=(page:any)=>page.data.flatMap((t:any)=>t.items.map((i:any)=>i.id));
test('bounded initial page, lazy logs, complete scrollback, stable cursor after new arrivals',async()=>{
 const cache=new HistoryCache(':memory:',async()=>{throw Error('Unexpected native history read');});
 try{
  cache.ingest(thread(0,40),null);const first=cache.cachedPage('main');
  assert.equal(ids(first).length,HISTORY_PAGE_SIZE);assert(JSON.stringify(first).length<20_000);assert(!JSON.stringify(first).includes('x'.repeat(1000)));
  const seen=ids(first),cursor=first.nextCursor;
  cache.ingest(thread(20,41),null);
  let page=await cache.page('main',cursor);
  while(true){seen.unshift(...ids(page));if(!page.nextCursor)break;page=await cache.page('main',page.nextCursor);}
  assert.equal(seen.length,120);assert.equal(new Set(seen).size,120);assert(!seen.includes('u-40'));assert.equal(seen[0],'u-0');
  const activity=cache.activity('main','turn-0','activity:tool-0');assert.equal(activity.items.length,1);assert(activity.items[0].detailAvailable);assert(activity.items[0].aggregatedOutput.length<1100);
  assert.equal(cache.item('main','turn-0','tool-0').aggregatedOutput.length,200_000);
  assert.throws(()=>cache.cachedPage('other',cursor),/cursor/);
 }finally{cache.close();}
});
test('native pages are deduplicated, indexed and reused after gateway restart',async()=>{
 const root=await mkdtemp(join(tmpdir(),'history-cache-')),file=join(root,'history.sqlite');let calls=0;
 let cache=new HistoryCache(file,async(id,cursor)=>{calls++;assert.equal(id,'main');assert.equal(cursor,'native-10');return {data:thread(0,10).turns.reverse(),nextCursor:null};});
 try{
  cache.ingest(thread(10,12),'native-10');const cursor=cache.cachedPage('main').nextCursor!;
  const [a,b]=await Promise.all([cache.page('main',cursor),cache.page('main',cursor)]);
  assert.deepEqual(a,b);assert.equal(calls,1);assert(ids(a).length>0);
  cache.close();cache=new HistoryCache(file,async()=>{throw Error('Refetched cached history');});
  assert.deepEqual(await cache.page('main',cursor),a);
  assert.equal(cache.item('main','turn-0','tool-0').aggregatedOutput.length,200_000);
 }finally{cache.close();await rm(root,{recursive:true,force:true});}
});
test('a single long turn pages messages and activity independently without gaps',async()=>{
 const cache=new HistoryCache(':memory:',async()=>{throw Error('Unexpected fetch');});
 try{
  const items=Array.from({length:80},(_,n)=>({id:'m-'+n,type:'agentMessage',text:'message '+n}));
  const tools=Array.from({length:53},(_,n)=>({id:'t-'+n,type:'commandExecution',command:'command '+n,aggregatedOutput:'output'}));
  cache.ingest({id:'main',turns:[{id:'long',status:'completed',items:[...items,...tools]}]},null);
  let page=cache.cachedPage('main'),all=ids(page);
  while(page.nextCursor){page={...await cache.page('main',page.nextCursor),gap:undefined};all.unshift(...ids(page));}
  assert.equal(all.length,81);assert.equal(new Set(all).size,81);
  let activity=cache.activity('main','long','activity:t-0'),logs=activity.items;
  while(activity.nextCursor){activity=cache.activity('main','long','activity:t-0',activity.nextCursor);logs.push(...activity.items);}
  assert.equal(logs.length,53);assert.equal(logs.at(-1).id,'t-52');
 }finally{cache.close();}
});
