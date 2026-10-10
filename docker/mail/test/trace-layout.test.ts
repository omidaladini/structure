import test from 'node:test';import assert from 'node:assert/strict';
import {StableLanes,semanticMarks,geometry,zoomWindow,density} from '../web/trace-layout.js';
import type {TraceSpan} from '../src/web/execution-trace.js';
const span=(id:string,start:number,end:number|null,extra:Partial<TraceSpan>={}):TraceSpan=>({id,agentId:'a',turnId:'t',parentSpanId:null,category:'tool',kind:'shellCommand',label:id,start,end,status:end===null?'running':'completed',timing:'native',relatedAgentIds:[],metadata:{},...extra});
test('stable lanes preserve concurrent work across late arrival, completion and viewport changes',()=>{
 const lanes=new StableLanes(),a=span('a',10,50),b=span('b',20,null),c=span('c',50,80);const initial=new Map(lanes.assign([a,b,c]));assert.notEqual(initial.get('a'),initial.get('b'));assert.equal(initial.get('a'),initial.get('c'));
 const next=lanes.assign([span('late',0,90),a,{...b,end:40},c]);for(const s of [a,b,c])assert.equal(next.get(s.id),initial.get(s.id));assert.notEqual(next.get('late'),next.get('a'));assert.notEqual(next.get('late'),next.get('b'));
 const marks=semanticMarks([a,b,c],next,{start:19,end:21},500,100);assert.equal(marks.find(x=>x.id==='b')?.lane,initial.get('b'));
});
test('aggregation follows pixel density, retains idle holes, context boundaries and errors',()=>{
 const spans=Array.from({length:100},(_,i)=>span(String(i),i*20,i*20+5,i===4?{status:'error'}:{}));const lanes=new StableLanes().assign(spans),wide=semanticMarks(spans,lanes,{start:0,end:300000},600,300000);
 assert.equal(wide.length,1);assert.equal(wide[0].spans.length,100);assert.equal(wide[0].errors,1);assert.equal(wide[0].intervals.length,100);assert.deepEqual(wide[0].intervals.slice(0,2),[{start:0,end:5},{start:20,end:25}]);
 const narrow=semanticMarks(spans,lanes,{start:0,end:100},600,300000);assert(narrow.every(m=>m.spans.length===1));
 const different=[span('a',0,1),span('b',2,3,{turnId:'another'}),span('c',4,5,{category:'llm'})];assert.equal(semanticMarks(different,new StableLanes().assign(different),{start:0,end:300000},600,300000).length,3);
});
test('geometry clips real durations without exaggerating short or zero-duration events',()=>{
 const w={start:100,end:200};assert.deepEqual(geometry(span('cross',50,150),w,1000,300),{left:0,width:500,clippedStart:true,clippedEnd:false});
 assert.equal(geometry(span('millisecond',120,121),w,1000,300).width,10);assert.equal(geometry(span('point',120,120),w,1000,300).width,0);assert.equal(geometry(span('running',190,null),w,1000,300).width,100);
});
test('cursor zoom retains the exact time under the pointer at subsecond scales',()=>{
 const w={start:1e12,end:1e12+300000},anchor=w.start+123000;const next=zoomWindow(w,.001,.41);assert.equal(next.start+(next.end-next.start)*.41,anchor);assert.equal(next.end-next.start,300);
});
test('full-session density covers multiple days and does not lose error markers',()=>{
 const end=85*3600000;const d=density([span('early',0,50),span('late',end-5,end,{status:'error'})],{start:0,end},end,256);assert.equal(d.counts[0],1);assert.equal(d.counts[255],1);assert.equal(d.counts[128],0);assert(d.errors.has(255));
});
test('thousands of events aggregate into bounded marks and independent open work stays separate',()=>{
 const spans=Array.from({length:4000},(_,i)=>span(String(i),i*2,i*2+1));spans.push(span('running',0,null));const lanes=new StableLanes().assign(spans),marks=semanticMarks(spans,lanes,{start:0,end:300000},600,300000);assert.equal(marks.length,2);assert.notEqual(marks[0].lane,marks[1].lane);
});
