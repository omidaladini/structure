import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
const now=Date.now();
const span=(id,start,end,kind,label,details=[])=>({id,start:now+start,end:end===null?null:now+end,kind,label,details,sampled:false});
const rows=[
 {id:'main',parentId:null,name:'Codex',task:'Coordinate the workspace review',observedAt:now,spans:[span('m1',-280000,-220000,'model','Model working'),span('m2',-220000,-190000,'tool','Running command',['rg --files src']),span('m3',-190000,-140000,'model','Model working'),span('m4',-140000,null,'agent','Waiting for agents',['Waiting for Atlas and Nova'])]},
 {id:'atlas',parentId:'main',name:'Atlas',task:'Verify the API and reconnect behavior',observedAt:now,spans:[span('a1',-190000,-105000,'model','Model working'),span('a2',-105000,null,'tool','Running command',['npm test -- --runInBand'])]},
 {id:'nova',parentId:'main',name:'Nova',task:'Review interface accessibility',observedAt:now,spans:[span('n1',-190000,-150000,'model','Model working'),span('n2',-150000,-95000,'tool','Waiting for tool',['browser / inspect_page']),span('n3',-95000,-45000,'model','Model working'),span('n4',-45000,null,'idle','Completed')]},
];
const snapshot={app:'all-preview',ready:true,mainId:'main',threads:[{id:'main',turns:[]}],cursors:{},requests:[],activity:{version:1,at:now,rows}};
const browser=await puppeteer.launch({executablePath:process.env.PUPPETEER_EXECUTABLE_PATH||'/usr/bin/chromium-browser',args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.setViewport({width:1440,height:1000});
 await page.evaluateOnNewDocument(snapshot=>{
  class FakeSource extends EventTarget{constructor(){super();window.testStream=this;setTimeout(()=>this.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(snapshot)})),50);}close(){}}
  window.EventSource=FakeSource;window.fetch=()=>Promise.resolve(new Response('{}',{status:200}));
 },snapshot);
 await page.goto('http://127.0.0.1:4546/codex/');await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('Connected'));
 await page.click('#menu');await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=-1);await page.click('#open-activity');await page.waitForSelector('.timeline-span');
 assert.equal(await page.$eval('#scroll',n=>n.hidden),true);
 assert.equal(await page.$$eval('.timeline-row',n=>n.length),3);
 await page.click('.timeline-row:nth-child(2) .timeline-name');
 await page.waitForFunction(()=>document.querySelector('.inspector-command')?.textContent==='npm test -- --runInBand');
 await page.screenshot({path:'/artifacts/activity-desktop.png'});
 const bar=await page.$('.timeline-row:nth-child(2) .state-tool');await bar.focus();
 await new Promise(r=>setTimeout(r,1200));assert.equal(await bar.evaluate(n=>document.activeElement===n),true,'clock tick replaced focused bar');
 await bar.click();assert.match(await page.$eval('.monitor-connection',n=>n.textContent),/History/);
 await page.select('.monitor-toolbar select','60000');
 await page.click('.monitor-toolbar .quiet-button');
 await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('Connected'));
 if(await page.$eval('#activity-panel',n=>n.hidden)){await page.click('#menu');await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=-1);await page.click('#open-activity');}
 await page.select('.monitor-toolbar select','300000');
 await page.click('.timeline-row:nth-child(2) .timeline-name');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().right<=0);
 await page.screenshot({path:'/artifacts/activity-mobile.png'});
 await page.evaluate(()=>window.testStream.onerror());
 const frozen=await page.$eval('.inspector-duration',n=>n.textContent);await new Promise(r=>setTimeout(r,1300));
 assert.equal(await page.$eval('.inspector-duration',n=>n.textContent),frozen);
 assert.match(await page.$eval('.monitor-connection',n=>n.textContent),/Disconnected/);
 await page.evaluate(snapshot=>window.testStream.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(snapshot)})),snapshot);
 await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'}]);await page.screenshot({path:'/artifacts/activity-dark.png'});
 await page.click('.monitor-heading button');await page.waitForFunction(()=>document.querySelector('#activity-panel').hidden);
 assert.equal(await page.$eval('.composer-area',n=>n.hidden),false);assert.deepEqual(errors,[]);
 console.log('PASS activity UI: parallel colored lanes, interval inspection, time windows, stable focus, local clock, disconnect freeze, mobile/dark, return to chat');
}finally{await browser.close()}
