import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const browser=await puppeteer.launch({executablePath:process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser',args:['--no-sandbox','--disable-dev-shm-usage'],headless:true});
const page=await browser.newPage();
const errors=[];page.on('pageerror',e=>errors.push(String(e)));
try{
 await page.setViewport({width:390,height:844,deviceScaleFactor:1,isMobile:true,hasTouch:true});
 const key=(await readFile('/tmp/structure-web-native/home/structure-web/access-key','utf8')).trim();
 await page.goto('http://127.0.0.1:4546/codex/#key='+key,{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>document.querySelector('#connection')?.textContent==='Connected');
 await page.waitForSelector('.message.assistant');
 assert.equal(new URL(page.url()).hash,'');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await page.screenshot({path:'/artifacts/chat-mobile.png'});
 const before=await page.evaluate(()=>document.querySelectorAll('.message.user').length);
 await page.click('#menu');await page.screenshot({path:'/artifacts/drawer-mobile.png'});await page.click('#close-drawer');
 await page.type('#message','A browser test message');await page.waitForFunction(()=>!document.querySelector('#send').disabled);await page.click('#send');
 await page.waitForFunction(()=>[...document.querySelectorAll('.message.user')].some(n=>n.textContent==='A browser test message'));
 await page.waitForFunction(()=>document.querySelector('#working').hidden,{timeout:20000});
 await page.reload({waitUntil:'domcontentloaded'});
 await page.waitForFunction(n=>document.querySelectorAll('.message.user').length===n+1,{},before);
 await page.setViewport({width:1440,height:1000,deviceScaleFactor:1});
 await page.screenshot({path:'/artifacts/chat-desktop.png'});
 assert.deepEqual(errors,[]);
 console.log('PASS real browser: mobile overflow, private-link exchange, send, reload, desktop and drawer');
}finally{await browser.close();}
