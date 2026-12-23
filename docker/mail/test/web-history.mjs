import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import {setTimeout as sleep} from 'node:timers/promises';
const root=await mkdtemp(join(tmpdir(),'web-history-'));await mkdir(join(root,'structure-web'));
const turn=n=>({id:'turn-'+n,status:'completed',items:[
 {id:'u-'+n,type:'userMessage',content:[{type:'text',text:'Question '+n}]},
 ...Array.from({length:25},(_,j)=>({id:`tool-${n}-${j}`,type:'commandExecution',command:'echo '+j,aggregatedOutput:'OUTPUT '+n+' '+j+' '+'.'.repeat(9000),status:'completed',exitCode:0})),
 {id:'a-'+n,type:'agentMessage',text:'Answer '+n+'\n\n'+('A useful explanation. '.repeat(20))}
]});
const all=Array.from({length:60},(_,i)=>turn(i));
const state={app:'History test',ready:true,mainId:'main',capabilities:{images:true},threads:[{id:'main',turns:all.slice(-20)}],cursors:{main:'40'},requests:[],trace:{version:2,runId:'main',at:Date.now(),revision:1,agents:[],turns:[],spans:[],dropped:0,padding:'TRACE'.repeat(300000)}};
let nativeHistory=0;const subscribers=new Set();
const engine=http.createServer(async(req,res)=>{
 if(req.url==='/events'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: snapshot\ndata: '+JSON.stringify(state)+'\n\n');subscribers.add(res);res.on('close',()=>subscribers.delete(res));return;}
 if(req.url==='/state'){res.end(JSON.stringify(state));return;}
 let raw='';for await(const chunk of req)raw+=chunk;const input=JSON.parse(raw||'{}');
 if(req.url==='/history'){nativeHistory++;const end=Number(input.cursor),start=Math.max(0,end-20);res.end(JSON.stringify({data:all.slice(start,end).reverse(),nextCursor:start?String(start):null}));return;}
 res.writeHead(404).end('{}');
});await new Promise(r=>engine.listen(join(root,'engine.sock'),r));
const probe=http.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
const gateway=spawn(process.execPath,[new URL('../dist/web-server.mjs',import.meta.url).pathname],{env:{...process.env,CODEX_HOME:root,STRUCTURE_CODEX_SOCKET:join(root,'engine.sock'),STRUCTURE_WEB_PORT:String(port),STRUCTURE_WEB_HOST:'127.0.0.1'},stdio:['ignore','ignore','inherit']});
let browser;
const until=async fn=>{for(let i=0;i<200;i++){try{const result=await fn();if(result)return result;}catch{}await sleep(50);}throw Error('Timed out');};
try{
 const key=await until(()=>readFile(join(root,'structure-web/access-key'),'utf8'));
 await until(async()=>(await fetch(`http://127.0.0.1:${port}/codex/api/auth`)).ok);
 browser=await puppeteer.launch({executablePath:process.env.PUPPETEER_EXECUTABLE_PATH||'/usr/bin/chromium-browser',args:['--no-sandbox','--disable-dev-shm-usage'],headless:true});
 const page=await browser.newPage();await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 const errors=[],requests=[];page.on('pageerror',e=>errors.push(String(e)));page.on('request',r=>requests.push(r.url()));
 const session=await page.createCDPSession();await session.send('Network.enable');let transferred=0;session.on('Network.dataReceived',e=>transferred+=e.encodedDataLength);
 const start=Date.now();await page.goto(`http://127.0.0.1:${port}/codex/#key=${key.trim()}`);
 await page.waitForSelector('#connection.online');await page.waitForSelector('.message.assistant');
 assert(await page.$$eval('.message',nodes=>nodes.length)<=20);assert(!requests.some(r=>r.includes('activity=1')));assert(!requests.some(r=>r.endsWith('/api/state')));
 console.log('Initial connected load ms/bytes:',Date.now()-start,transferred);
 assert(transferred<250_000,'Initial load is too large');
 const before=await page.$eval('#messages',n=>n.firstElementChild.dataset.id||n.firstElementChild.querySelector('[data-id]')?.dataset.id);
 const initialCount=await page.$$eval('.message.user',n=>n.length);
 await page.$eval('#scroll',n=>{n.scrollTop=0;});
 await page.waitForFunction(count=>document.querySelectorAll('.message.user').length>count,{},initialCount);
 assert(await page.$eval('#scroll',n=>n.scrollTop)>0,'Prepending history lost the reading position');
 // Download all older pages, including native history beyond the engine cache.
 for(let i=0;i<30;i++){
  if(await page.$eval('#older',n=>n.hidden))break;
  await page.$eval('#older',n=>n.click());await page.waitForFunction(()=>!document.querySelector('#older').disabled);await sleep(80);
 }
 assert.equal(await page.$$eval('.message.user',n=>n.length),60);assert.equal(nativeHistory,2);
 const loaded=await page.$$eval('.message.user',n=>n.map(x=>x.textContent));assert.equal(new Set(loaded).size,60);
 // Reconnect replaces the live tail but preserves downloaded scrollback.
 for(const response of subscribers)response.destroy();
 await sleep(3500);await page.waitForSelector('#connection.online');
 assert.equal(await page.$$eval('.message.user',n=>n.length),60);
 // Activity is paged only when expanded, with full outputs behind an explicit action.
 await page.$eval('.work-strip',n=>{n.open=true;});await page.waitForSelector('.tool-item');
 assert.equal(await page.$$eval('.tool-item',n=>n.length),20);
 await page.$eval('.more-activity',n=>n.click());await page.waitForFunction(()=>document.querySelectorAll('.tool-item').length===25);
 await page.$eval('.load-detail',n=>n.click());await page.waitForFunction(()=>document.querySelector('.tool-item pre').textContent.length>9000);
 const newTurn=turn(60);state.threads[0].turns.push(newTurn);
 for(const response of subscribers)response.write('event: native\ndata: '+JSON.stringify({method:'turn/completed',params:{threadId:'main',turn:newTurn}})+'\n\n');
 await page.waitForFunction(()=>document.querySelectorAll('.message.user').length===61);
 assert.equal(await page.$$eval('.message.user',n=>new Set(n.map(x=>x.textContent)).size),61);
 // Cached pages should not call native history again after a reload.
 await page.reload();await page.waitForSelector('#connection.online');await page.waitForSelector('.message.user');
 for(let i=0;i<30;i++){if(await page.$eval('#older',n=>n.hidden))break;await page.$eval('#older',n=>n.click());await page.waitForFunction(()=>!document.querySelector('#older').disabled);await sleep(80);}
 assert.equal(nativeHistory,2);assert.equal(await page.$$eval('.message.user',n=>n.length),61);
 await page.click('#menu');
 await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=-1);
 await page.click('#open-activity');await until(()=>requests.some(r=>r.includes('activity=1')));
 assert.deepEqual(errors,[]);
 console.log('PASS paginated web history: bounded startup, automatic scrollback, stable position, native pagination, reconnect retention, lazy output, live arrivals, cached reload, on-demand timeline');
}finally{
 await browser?.close();gateway.kill();await new Promise(r=>gateway.once('exit',r));for(const res of subscribers)res.destroy();await new Promise(r=>engine.close(r));await rm(root,{recursive:true,force:true});
}
