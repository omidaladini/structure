// Browser regression for live following and completion-ordered concurrent work.
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
const now=Date.now();
const span=(id,start,end)=>({id,agentId:'main',turnId:'turn',parentSpanId:null,start:now+start,end:end===null?null:now+end,category:'tool',kind:'shellCommand',label:id,status:end===null?'running':'completed',timing:'native',relatedAgentIds:[],metadata:{toolCall:true}});
const completed=Array.from({length:40},(_,i)=>span('done-'+i,-280000+i*5000,-279000+i*5000));
const open=Array.from({length:5},(_,i)=>span('open-'+i,-250000+i*10000,null));
const snapshot={app:'Live trace',ready:true,mainId:'main',threads:[{id:'main',status:{type:'active'},turns:[]}],cursors:{},requests:[],trace:{version:2,runId:'main',at:now,revision:1,agents:[{id:'main',parentId:null,name:'Codex',task:'Concurrent work',start:now-290000,status:'running',observedAt:now}],turns:[],spans:[...completed,...open],dropped:0,modelCalls:null}};
const browser=await puppeteer.launch({executablePath:process.env.PUPPETEER_EXECUTABLE_PATH||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.setViewport({width:1100,height:700});
 await page.evaluateOnNewDocument(snapshot=>{
  class FakeSource extends EventTarget{constructor(){super();window.testStream=this;if(!window.fixtureSent){window.fixtureSent=true;setTimeout(()=>this.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(snapshot)})),50)}}close(){}}
  window.EventSource=FakeSource;window.fetch=()=>Promise.resolve(new Response('{}',{status:200}));
  window.motions=[];const animate=Element.prototype.animate;Element.prototype.animate=function(...args){window.motions.push(this.dataset.span);return animate.apply(this,args);};
 },snapshot);
 await page.goto('http://127.0.0.1:4546/codex/');await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('Connected'));
 await page.click('#menu');await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=-1);await page.click('#open-activity');await page.waitForSelector('.timeline-name');await page.click('.timeline-name');
 const list='.trace-virtual',bottom=()=>page.$eval(list,n=>n.scrollHeight-n.clientHeight-n.scrollTop);
 const order=()=>page.$$eval('.trace-span-row',rows=>rows.sort((a,b)=>parseFloat(a.style.top)-parseFloat(b.style.top)).map(n=>n.dataset.span));
 let revision=1;const send=async spans=>{await page.evaluate(delta=>window.testStream.dispatchEvent(new MessageEvent('trace',{data:JSON.stringify(delta)})),{runId:'main',at:Date.now(),revision:++revision,agents:[],turns:[],spans,removed:[],dropped:0,modelCalls:null});await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));};
 await page.waitForFunction(()=>document.querySelector('.trace-virtual').scrollTop>0);assert((await bottom())<2,'opening an expanded trace did not follow the bottom');assert.deepEqual((await order()).slice(-5),open.map(s=>s.id));
 assert(await page.$eval(list,n=>n.getBoundingClientRect().bottom<=document.querySelector('#activity-panel').getBoundingClientRect().bottom),'page did not follow the expanded trace into view');
 // Reading below the live list must not pull the whole page back to the list.
 const pageScroll=await page.$eval('#activity-panel',n=>{n.scrollTop=n.scrollHeight;return n.scrollTop});
 assert(pageScroll>50,'fixture needs an outer page scrollbar');
 await send([span('background-arrival',-280500,-280400)]);
 assert.equal(await page.$eval('#activity-panel',n=>n.scrollTop),pageScroll,'streaming work scrolled the outer page upward');
 await new Promise(r=>setTimeout(r,5500));
 assert.equal(await page.$eval('#activity-panel',n=>n.scrollTop),pageScroll,'periodic refresh scrolled the outer page upward');
 const retained=await page.$('.trace-span-row[data-span="open-1"]');
 await send([{...open[2],end:now-200,status:'completed'}]);assert.deepEqual((await order()).slice(-5),['open-2','open-0','open-1','open-3','open-4']);assert(await retained.evaluate(n=>n.isConnected),'resort recreated an existing row');assert((await page.evaluate(()=>window.motions)).includes('open-2'),'finishing a concurrent operation did not animate its move');
 // A very old start finishing now belongs after earlier completions, before all open spans.
 await send([span('late-finish',-289000,-100),span('newest-open',-50,null)]);assert.deepEqual((await order()).slice(-7),['open-2','late-finish','open-0','open-1','open-3','open-4','newest-open']);assert((await bottom())<2,'new work did not keep the list at the bottom');assert.deepEqual(await page.$$eval('.trace-span-row',rows=>rows.map(n=>n.dataset.span)),await order(),'keyboard order differs from visual order');
 await new Promise(r=>setTimeout(r,300));await page.screenshot({path:'/artifacts/trace-live-follow.png'});
 // Actual wheel input pauses follow and retains the visible row through a reorder.
 const box=await page.$eval(list,n=>{const b=n.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}});await page.mouse.move(box.x,box.y);await page.mouse.wheel({deltaY:-160});await page.waitForFunction(()=>document.querySelector('.monitor-connection').textContent.includes('scroll paused'));
 await new Promise(r=>setTimeout(r,300));
 const anchor=await page.$eval(list,n=>{const row=[...n.querySelectorAll('.trace-span-row')].sort((a,b)=>parseFloat(a.style.top)-parseFloat(b.style.top)).find(r=>parseFloat(r.style.top)>=n.scrollTop);return{id:row.dataset.span,offset:parseFloat(row.style.top)-n.scrollTop,scroll:n.scrollTop}});
 await send([span('earlier-finish',-288000,-286000)]);const after=await page.$eval(list,(n,id)=>{const row=n.querySelector(`[data-span="${id}"]`);return{offset:parseFloat(row.style.top)-n.scrollTop,gap:n.scrollHeight-n.clientHeight-n.scrollTop}},anchor.id);assert.equal(after.offset,anchor.offset,'history anchor jumped on reordered update');assert(after.gap>50,'update forced the reader back to live');
 await page.click('.monitor-toolbar .quiet-button[title]');await page.waitForFunction(()=>document.querySelector('.monitor-connection').textContent==='Live · following');assert((await bottom())<2,'Live did not restore following');
 await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'reduce'}]);await page.evaluate(()=>window.motions=[]);await send([{...open[4],end:now-50,status:'completed'}]);assert.equal(await page.evaluate(()=>window.motions.length),0,'reduced-motion preference was ignored');
 // Inspection freezes the time window and reveals details without undoing its scroll.
 await page.click('.trace-span-row[data-span="newest-open"] .trace-operation');await page.waitForFunction(()=>document.querySelector('.monitor-connection').textContent.includes('History'));assert.match(await page.$eval('.inspector-heading',n=>n.textContent),/newest-open/);
 const inspectorPosition=await page.$eval('.activity-inspector',n=>({top:n.getBoundingClientRect().top,panelTop:document.querySelector('#activity-panel').getBoundingClientRect().top,scroll:document.querySelector('#activity-panel').scrollTop,maxScroll:document.querySelector('#activity-panel').scrollHeight-document.querySelector('#activity-panel').clientHeight}));
 assert(inspectorPosition.top>=inspectorPosition.panelTop&&(inspectorPosition.top<200||Math.abs(inspectorPosition.scroll-inspectorPosition.maxScroll)<2),'render anchor undid inspector navigation: '+JSON.stringify(inspectorPosition));
 await send([span('arrives-during-inspection',-5,null)]);
 assert.equal(await page.$eval('#activity-panel',n=>n.scrollTop),inspectorPosition.scroll,'streaming update moved the inspector reader');
 assert.deepEqual(errors,[]);console.log('PASS live trace: completion order, five concurrent spans, animated identity-preserving reorder, live scroll, outer page stability across events/timer refresh, inspector navigation, manual pause/anchor, resume, and reduced motion');
}finally{await browser.close();}
