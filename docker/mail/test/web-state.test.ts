import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SendLedger } from '../src/web/ledger.js';
import { RpcError } from '../src/web/rpc.js';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { atomic, body } from '../src/web/io.js';
import { activeTurn, applyEvent, bounded, agentActivity, type Thread } from '../src/web/state.js';
import { createHash } from 'node:crypto';

test('send identity survives restart and uncertain delivery is never automatically replayed', async () => {
 const dir=await mkdtemp(join(tmpdir(),'web-ledger-'));
 try {
  let calls=0;const payload={text:'Make a change',threadId:'thread-1'};
  const first=new SendLedger(dir);
  const result=await first.run('request-000000001',payload,async()=>{calls++;return {turnId:'turn-1'};});
  assert.equal(result.status,'accepted');
  const restarted=new SendLedger(dir);
  assert.equal((await restarted.run('request-000000001',payload,async()=>{calls++;})).status,'accepted');
  assert.equal(calls,1);
  await assert.rejects(restarted.run('request-000000001',{text:'Different'},async()=>{}),/different content/);
  const uncertain=await first.run('request-000000002',payload,async()=>{calls++;throw new RpcError('lost response',true);});
  assert.equal(uncertain.status,'uncertain');
  assert.equal((await restarted.run('request-000000002',payload,async()=>{calls++;})).status,'uncertain');
  const hash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  await atomic(join(dir,'request-000000003.json'),{hash,status:'pending'});
  assert.equal((await restarted.run('request-000000003',payload,async()=>{calls++;})).status,'uncertain');
  assert.equal(calls,2);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('native completion replaces streamed prefixes without duplicate text and preserves items when omitted',()=>{
 const t:Thread={id:'t',turns:[]};
 applyEvent(t,'turn/started',{turn:{id:'a',status:'inProgress',items:[]}});
 applyEvent(t,'item/started',{turnId:'a',item:{id:'m',type:'agentMessage',text:''}});
 applyEvent(t,'item/agentMessage/delta',{turnId:'a',itemId:'m',delta:'Hello'});
 applyEvent(t,'item/completed',{turnId:'a',item:{id:'m',type:'agentMessage',text:'Hello world'}});
 applyEvent(t,'turn/completed',{turn:{id:'a',status:'completed',items:[]}});
 assert.equal(t.turns[0].items[0].text,'Hello world');assert.equal(activeTurn(t),undefined);
});
test('browser history may retain older turns while engine cache stays bounded',()=>{
 const engine:Thread={id:'t',turns:[]},browser:Thread={id:'t',turns:[]};
 for(let n=0;n<40;n++){
  const p={turn:{id:String(n),status:'completed',items:[]}};
  applyEvent(engine,'turn/completed',p);applyEvent(browser,'turn/completed',p,Infinity);
 }
 assert.equal(engine.turns.length,30);assert.equal(browser.turns.length,40);
});

test('turn completion preserves user items omitted by the native completion payload',()=>{
 const t:Thread={id:'t',turns:[{id:'a',status:'inProgress',items:[{id:'u',type:'userMessage',content:[]},{id:'m',type:'agentMessage',text:'Hi'}]}]};
 applyEvent(t,'turn/completed',{turn:{id:'a',status:'completed',items:[{id:'m',type:'agentMessage',text:'Hi there'}]}});
 assert.deepEqual(t.turns[0].items.map(i=>i.id),['u','m']);assert.equal(t.turns[0].items[1].text,'Hi there');
});


test('large tool histories retain the initiating message and final answer', () => {
 const items = [{id:'user',type:'userMessage'}, ...Array.from({length:600}, (_,i) => ({id:String(i),type:'commandExecution'})), {id:'final',type:'agentMessage',text:'Done'}];
 const view = bounded(items);
 assert.equal(view.length,500); assert.equal(view[0].id,'user'); assert.equal(view.at(-1).id,'final');
});


test('child status uses parent completion before opening transcript and never shows stale work as active',()=>{
 const child:Thread={id:'child',parentThreadId:'parent',status:{type:'idle'},turns:[]};
 const parent:Thread={id:'parent',turns:[{id:'p',status:'completed',items:[{id:'started',type:'subAgentActivity',agentThreadId:'child',agentPath:'/root/review',kind:'started'},{id:'done',type:'subAgentActivity',agentThreadId:'child',agentPath:'/root/review',kind:'completed'}]}]};
 const all=new Map([['parent',parent],['child',child]]);
 assert.deepEqual(agentActivity(child,all),{task:'review',status:'Completed'});
 child.turns=[{id:'stale',status:'inProgress',items:[]}];
 assert.equal(agentActivity(child,all).status,'Completed');
 child.status={type:'active',activeFlags:[]};assert.equal(agentActivity(child,all).status,'Working');
 child.status={type:'systemError'};assert.equal(agentActivity(child,all).status,'Error');
});
test('live plans update in place and survive the completion event',()=>{
 const t:Thread={id:'main',turns:[]};
 applyEvent(t,'turn/plan/updated',{turnId:'p',plan:[{step:'Verify reconnect',status:'inProgress'}]});
 applyEvent(t,'turn/plan/updated',{turnId:'p',plan:[{step:'Verify reconnect',status:'completed'}]});
 applyEvent(t,'turn/completed',{turn:{id:'p',status:'completed',items:[]}});
 assert.deepEqual(t.turns[0].plan,[{step:'Verify reconnect',status:'completed'}]);
});


test('HTTP chat preserves Unicode split across network chunks and enforces its byte limit',async()=>{
 const value={text:'Café — سلام 👋'};
 const bytes=Buffer.from(JSON.stringify(value));
 const stream=Readable.from([...bytes].map(byte=>Buffer.from([byte]))) as IncomingMessage;
 assert.deepEqual(await body(stream),value);
 await assert.rejects(body(Readable.from([Buffer.alloc(65537)]) as IncomingMessage),/Message too large/);
});
