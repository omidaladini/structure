import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
const browser=await puppeteer.launch({executablePath:process.env.PUPPETEER_EXECUTABLE_PATH||'/usr/bin/chromium-browser',args:['--no-sandbox','--disable-dev-shm-usage'],headless:true});
const page=await browser.newPage();
const errors=[];page.on('pageerror',error=>errors.push(String(error)));
const turns=Array.from({length:12},(_,i)=>({id:'turn-'+i,status:i===11?'inProgress':'completed',items:[
 {id:'u-'+i,type:'userMessage',content:[{type:'text',text:i===11?'Can you check the reconnect behavior?':'Let’s keep the interface simple and thoughtful.'}]},
 {id:'a-'+i,type:'agentMessage',text:i===11?'I’m checking the connection now.':'The conversation stays with Codex. **Both interfaces share the same thread.**\n\n- Messages arrive in order.\n- Your draft stays on this device.\n- Reconnecting restores the latest activity.\n\n<img src=x onerror="window.hacked=true"><a href="javascript:alert(1)">Unsafe link</a>'},
]}));
turns[11].items.push({id:'child-done',type:'subAgentActivity',kind:'completed',agentThreadId:'child',agentPath:'/root/reconnect-review'});
turns[11].items.push({id:'command',type:'commandExecution',status:'completed',command:'npm test',aggregatedOutput:'All checks passed',exitCode:0,durationMs:1250});
const fixture={app:'sample-app',ready:true,mainId:'main',threads:[{id:'main',name:'Codex',turns},{id:'child',parentThreadId:'main',agentNickname:'Atlas',status:{type:'active'},turns:[{id:'c',status:'inProgress',items:[{id:'ca',type:'agentMessage',text:'Reviewing the reconnect tests.'}]}]}],cursors:{},requests:[{id:'child-question',method:'item/tool/requestUserInput',params:{threadId:'child',questions:[{id:'q',question:'Child clarification'}]}}]};
try{
 await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await page.evaluateOnNewDocument(snapshot=>{
  class FakeSource extends EventTarget{
   constructor(){super();window.testStream=this;setTimeout(()=>this.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(snapshot)})),80);}
   close(){}
  }
  window.EventSource=FakeSource;
  const original=window.fetch;
  window.fetch=(url,options)=>String(url).endsWith('/api/session')?Promise.resolve(new Response('{}',{status:200})):String(url).endsWith('/api/agent')?Promise.resolve(new Response(JSON.stringify(snapshot.threads[1]),{status:200})):original(url,options);
 },fixture);
 await page.goto('http://127.0.0.1:4546/codex/',{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>document.querySelectorAll('.message.user').length===12);
 assert.equal(await page.evaluate(()=>!!window.hacked||!!document.querySelector('.message img')||!!document.querySelector('a[href^="javascript:"]')),false);
 // Reading older messages must not jump when more output arrives.
 await page.evaluate(()=>{document.querySelector('#scroll').scrollTop=100;});
 await new Promise(r=>setTimeout(r,150));
 const top=await page.evaluate(()=>document.querySelector('#scroll').scrollTop);
 await page.evaluate(()=>window.testStream.dispatchEvent(new MessageEvent('native',{data:JSON.stringify({method:'item/agentMessage/delta',params:{threadId:'main',turnId:'turn-11',itemId:'a-11',delta:' Still working.'}})})));
 await new Promise(r=>setTimeout(r,200));
 assert.equal(await page.evaluate(()=>document.querySelector('#scroll').scrollTop),top);
 // The mobile header keeps navigation clear of the transcript.
 assert(await page.evaluate(()=>document.querySelector('#jump').getBoundingClientRect().bottom<=document.querySelector('#scroll').getBoundingClientRect().top));
 await page.click('#menu');
 await page.goBack();
 await page.waitForFunction(()=>document.querySelector('#drawer').inert);
 await page.tap('#menu');
 await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=0);
 await page.touchscreen.touchStart(260,380);
 await page.touchscreen.touchMove(70,380);
 await page.touchscreen.touchEnd();
 await page.waitForFunction(()=>document.querySelector('#drawer').inert,{timeout:3000});
 await page.click('#timeline');
 await page.waitForFunction(()=>!document.querySelector('#activity-panel').hidden);
 await page.goBack();
 await page.waitForFunction(()=>!document.querySelector('#scroll').hidden);
 assert.equal(await page.$eval('#scroll',n=>n.scrollTop),top);
 await page.click('#menu');
 await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=0);
 await page.click('.agent.child');
 await page.waitForFunction(()=>document.querySelector('#compose').hidden);
 await page.goBack();
 await page.waitForFunction(()=>!document.querySelector('#compose').hidden);
 assert.equal(await page.$eval('#scroll',n=>n.scrollTop),top);
 await page.click('#jump');
 await page.focus('#message');
 await page.keyboard.type('Mobile draft');
 await page.setViewport({width:320,height:420,isMobile:true,hasTouch:true});
 await page.waitForFunction(()=>document.querySelector('#compose').getBoundingClientRect().bottom<=innerHeight);
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.querySelector('#message').value==='Mobile draft'));
 await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await page.screenshot({path:'/artifacts/chat-mobile.png'});
 await page.click('#menu');await page.waitForSelector('.agent.child');
 await page.waitForFunction(()=>document.querySelector('#drawer').getBoundingClientRect().left>=0);
 await page.screenshot({path:'/artifacts/agents-mobile.png'});
 assert.equal(await page.$eval('.agent.child .agent-preview',n=>n.textContent),'reconnect-review');
 await page.click('.agent.child');await page.waitForFunction(()=>document.querySelector('#compose').hidden);
 assert.equal(await page.evaluate(()=>document.querySelector('#readonly').hidden),false);
 assert.equal(await page.$eval('#view-name',n=>n.textContent),'Atlas');
 assert.equal(await page.$eval('#questions',n=>n.children.length),0);
 assert.equal(await page.$eval('.message.assistant',n=>n.dataset.author),'ATLAS');
 await page.screenshot({path:'/artifacts/agent-chat-mobile.png'});
 await page.click('#return-main');await page.waitForFunction(()=>!document.querySelector('#compose').hidden);
 await page.$eval('.work-strip',n=>{n.scrollIntoView({block:'center'});n.open=true;});
 await page.waitForFunction(()=>document.querySelector('.activity-status')?.textContent==='Done · 1.3s');
 await page.evaluate(()=>window.testStream.dispatchEvent(new MessageEvent('native',{data:JSON.stringify({method:'turn/plan/updated',params:{threadId:'main',turnId:'turn-11',plan:[{step:'Verify reconnect',status:'completed'}]}})})));
 await page.waitForSelector('.plan-step.completed');
 await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'}]);
 await page.screenshot({path:'/artifacts/chat-dark.png'});
 assert.deepEqual(errors,[]);
 console.log('PASS browser fixtures: HTML sanitization, stable scroll during streaming, read-only subagent drawer, dark mode');
}finally{await browser.close();}
