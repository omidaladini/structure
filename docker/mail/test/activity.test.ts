import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityJournal, describeActivity, type ActivityState } from '../src/web/activity.js';
import { applyEvent, type Thread } from '../src/web/state.js';
const state:ActivityState={kind:'model',label:'Model working',details:[]};
test('activity follows model, parallel tools, agent waits and input without treating background servers as blocking',()=>{
 const t:Thread={id:'main',turns:[],status:{type:'active'}};const all=new Map([['main',t]]);
 applyEvent(t,'turn/started',{turn:{id:'turn',status:'inProgress',items:[]}});
 assert.equal(describeActivity(t,all).kind,'model');
 for(const id of ['a','b'])applyEvent(t,'item/started',{turnId:'turn',item:{id,type:'commandExecution',status:'inProgress',command:'sleep '+id}});
 assert.equal(describeActivity(t,all).label,'2 tools running');
 applyEvent(t,'item/completed',{turnId:'turn',item:{id:'a',type:'commandExecution',status:'completed'}});
 assert.deepEqual(describeActivity(t,all).details,['sleep b']);
 applyEvent(t,'item/completed',{turnId:'turn',item:{id:'b',type:'commandExecution',status:'completed'}});
 assert.equal(describeActivity(t,all,[],[{itemId:'native-process-item-differs',command:'sleep b'}]).kind,'tool','yielded command remains observable while its process runs');
 applyEvent(t,'item/started',{turnId:'turn',item:{id:'w',type:'collabAgentToolCall',tool:'wait',status:'inProgress',receiverThreadIds:[]}});
 assert.equal(describeActivity(t,all).kind,'agent');
 assert.equal(describeActivity(t,all,[{params:{threadId:'main',questions:[{question:'Which branch?'}]}}]).kind,'input');
 applyEvent(t,'turn/completed',{turn:{id:'turn',status:'completed',items:[]}});t.status={type:'idle'};
 const idle=describeActivity(t,all,[],[{command:'npm run dev'}]);assert.equal(idle.kind,'idle');assert.deepEqual(idle.details,['Background: npm run dev']);
});
test('timeline preserves exact observed transitions, coalesces unchanged state, and marks crash gaps rather than inventing time',()=>{
 const t:Thread={id:'main',turns:[]};const j=new ActivityJournal();
 assert(j.observe(t,state,1000));assert.equal(j.observe(t,state,3000),undefined);
 j.observe(t,{kind:'tool',label:'Running command',details:['npm test']},4000);
 assert.deepEqual(j.rows.get('main')!.spans.map(s=>[s.kind,s.start,s.end]),[['model',1000,4000],['tool',4000,null]]);
 j.touch(8000);const saved=JSON.parse(JSON.stringify(j.snapshot(8000)));
 const restarted=new ActivityJournal(saved);restarted.observe(t,state,14000);
 assert.deepEqual(restarted.rows.get('main')!.spans.map(s=>[s.start,s.end]),[[1000,4000],[4000,8000],[14000,null]]);
 restarted.observe(t,{kind:'idle',label:'Done',details:[]},13000);assert.equal(restarted.rows.get('main')!.spans.at(-1)!.start,14000);
});
test('sampling provenance, scope and bounded retention survive journal snapshots',()=>{
 const j=new ActivityJournal();const t:Thread={id:'child',parentThreadId:'main',turns:[]};
 for(let i=0;i<400;i++)j.observe(t,{...state,label:String(i)},i*1000,true,'review');
 assert.equal(j.snapshot(400000).rows[0].spans.length,300);
 assert.equal(j.snapshot(400000,id=>id==='main').rows.length,0);
 assert.equal(j.rows.get('child')!.spans.at(-1)!.sampled,true);
 assert.equal(j.rows.get('child')!.task,'review');
 j.close(400000);assert.equal(j.snapshot(90000_000).rows.length,0);
});


test('long command details coalesce and rapid bounded history keeps stable unique identities',()=>{
 const j=new ActivityJournal(),t:Thread={id:'main',turns:[]};
 const long={...state,details:['x'.repeat(1000)]};
 j.observe(t,long,1000,false,'task'.repeat(100));
 assert.equal(j.observe(t,long,2000,false,'task'.repeat(100)),undefined);
 for(let i=0;i<500;i++)j.observe(t,{...state,label:String(i)},3000);
 const spans=j.rows.get('main')!.spans;
 assert.equal(new Set(spans.map(s=>s.id)).size,spans.length);
});
