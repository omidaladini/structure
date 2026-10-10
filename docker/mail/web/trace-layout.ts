import {displayCategory,executionState,isPoint} from '../src/web/trace-semantics.js';
import type {TraceSpan,Category} from '../src/web/execution-trace.js';
export type Window={start:number;end:number};
export const chronological=(a:TraceSpan,b:TraceSpan)=>a.start-b.start||a.id.localeCompare(b.id);
export const spanEnd=(s:TraceSpan,now:number)=>isPoint(s)?s.start:Math.max(s.start,s.end??now);
export const intersects=(s:TraceSpan,w:Window,now:number)=>s.start<=w.end&&spanEnd(s,now)>=w.start;
export function geometry(s:TraceSpan,w:Window,pixels:number,now:number){
  const scale=pixels/Math.max(1,w.end-w.start),left=Math.max(w.start,s.start),right=Math.min(w.end,spanEnd(s,now));
  return {left:(left-w.start)*scale,width:Math.max(0,(right-left)*scale),clippedStart:s.start<w.start,clippedEnd:spanEnd(s,now)>w.end};
}
const overlaps=(a:TraceSpan,b:TraceSpan)=>a.start<=spanEnd(b,Infinity)&&b.start<=spanEnd(a,Infinity)&&!(spanEnd(a,Infinity)===b.start&&!isPoint(a))&&!(spanEnd(b,Infinity)===a.start&&!isPoint(b));
function insertion(items:TraceSpan[],s:TraceSpan){let lo=0,hi=items.length;while(lo<hi){const mid=(lo+hi)>>>1;if(chronological(items[mid],s)<0)lo=mid+1;else hi=mid;}return lo;}
function available(items:TraceSpan[]|undefined,s:TraceSpan){if(!items)return true;const i=insertion(items,s);return ![items[i-1],items[i]].some(x=>x&&overlaps(s,x));}
function insert(items:TraceSpan[],s:TraceSpan){items.splice(insertion(items,s),0,s);}
// Existing assignments win over late arrivals. Pan/zoom never reallocates lanes.
export class StableLanes {
  assignments=new Map<string,number>();
  assign(spans:TraceSpan[]){
    const ids=new Set(spans.map(s=>s.id));for(const id of this.assignments.keys())if(!ids.has(id))this.assignments.delete(id);
    const byId=new Map(spans.map(s=>[s.id,s])),lanes:TraceSpan[][]=[],pending:TraceSpan[]=[];
    for(const [id,lane] of this.assignments){const s=byId.get(id)!;if(!available(lanes[lane],s)){this.assignments.delete(id);pending.push(s);}else insert(lanes[lane]??=[],s);}
    const waiting=new Set(pending.map(s=>s.id)),requests=new Map<string,string>();for(const s of spans)if(s.metadata.modelRequestId&&!requests.has(s.metadata.modelRequestId))requests.set(s.metadata.modelRequestId,s.id);
    pending.push(...spans.filter(s=>!this.assignments.has(s.id)&&!waiting.has(s.id)).sort(chronological));
    for(const s of pending){const related=requests.get(s.metadata.modelRequestId),preferred=related&&this.assignments.get(related);
      let lane=typeof preferred==='number'&&available(lanes[preferred],s)?preferred:lanes.findIndex(items=>available(items,s));
      if(lane<0)lane=lanes.length;insert(lanes[lane]??=[],s);this.assignments.set(s.id,lane);
    }
    return this.assignments;
  }
}
export type TimelineMark={id:string;lane:number;category:Category;start:number;end:number;spans:TraceSpan[];intervals:Window[];errors:number};
// Aggregates retain disjoint intervals. A group is never painted as a solid
// envelope across an idle gap, and never mixes execution contexts or categories.
export function semanticMarks(spans:TraceSpan[],lanes:Map<string,number>,w:Window,pixels:number,now:number):TimelineMark[]{
  const scale=pixels/Math.max(1,w.end-w.start),result:TimelineMark[]=[],last=new Map<string,TimelineMark>();
  for(const s of spans.filter(s=>intersects(s,w,now)).sort(chronological)){
    const lane=lanes.get(s.id)??0,end=spanEnd(s,now),short=s.end!==null&&(end-s.start)*scale<18;
    const key=JSON.stringify([lane,displayCategory(s),executionState(s),isPoint(s),s.turnId,s.parentSpanId,s.metadata.modelRequestId||null]);const prior=last.get(key);
    if(short&&prior&&(s.start-prior.end)*scale<=7&&prior.spans[0].end!==null&&(spanEnd(prior.spans[0],now)-prior.spans[0].start)*scale<18){
      prior.spans.push(s);prior.end=Math.max(prior.end,end);prior.errors+=Number(s.status==='error'||s.category==='error');const interval=prior.intervals.at(-1)!;
      if(s.start<=interval.end)interval.end=Math.max(interval.end,end);else prior.intervals.push({start:s.start,end});
    }else{const mark={id:s.id,lane,category:displayCategory(s),start:s.start,end,spans:[s],intervals:[{start:s.start,end}],errors:Number(s.status==='error'||s.category==='error')};result.push(mark);last.set(key,mark);}
  }
  return result;
}
export function zoomWindow(w:Window,factor:number,position:number):Window{
  const at=Math.max(0,Math.min(1,position)),anchor=w.start+(w.end-w.start)*at,width=Math.max(1,(w.end-w.start)*factor);
  return {start:anchor-width*at,end:anchor+width*(1-at)};
}
export function density(spans:TraceSpan[],w:Window,now:number,bins=256){
  const counts=new Uint32Array(bins),states:Partial<Record<Category,Uint32Array>>={},errors=new Set<number>(),width=Math.max(1,w.end-w.start);
  for(const s of spans){if(!intersects(s,w,now))continue;const a=Math.max(0,Math.min(bins-1,Math.floor((s.start-w.start)/width*bins))),b=Math.max(a,Math.min(bins-1,Math.ceil((spanEnd(s,now)-w.start)/width*bins)-1));const category=displayCategory(s),state=states[category]??=new Uint32Array(bins);for(let i=a;i<=b;i++){counts[i]++;state[i]++;}if(s.status==='error'||s.category==='error')errors.add(a);}
  return {counts,states,errors};
}
