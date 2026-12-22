import http from 'node:http';
import { applyEvent } from './state.js';
import { sseFrames, eventFrame } from './legacy-trace.js';

type Send=(type:string,data:any)=>void;
const equal=(a:any,b:any)=>JSON.stringify(a)===JSON.stringify(b);

// A fallback update replaces only changed items, preserving browser-loaded history.
export function stateChanges(before:any,after:any):[string,any][] {
  if(!before||before.mainId!==after.mainId||before.ready!==after.ready)return [['snapshot',after]];
  const events:[string,any][]=[];
  const oldThreads=new Map((before.threads||[]).map((t:any)=>[t.id,t]));
  for(const thread of after.threads||[]){
    const old:any=oldThreads.get(thread.id);
    if(!old){events.push(['thread',thread]);continue;}
    const {turns,...meta}=thread,{turns:oldTurns,...oldMeta}=old;
    const previous=new Map(oldTurns.map((t:any)=>[t.id,t]));const changed=[];
    for(const turn of turns){
      const prior:any=previous.get(turn.id);if(equal(prior,turn))continue;
      const items=new Map((prior?.items||[]).map((i:any)=>[i.id,i]));
      changed.push({...turn,items:turn.items.filter((i:any)=>!equal(items.get(i.id),i)),itemOrder:turn.items.map((i:any)=>i.id)});
    }
    if(changed.length||!equal(meta,oldMeta))events.push(['threadPatch',{...meta,turns:changed}]);
  }
  if(!equal(before.cursors,after.cursors))for(const [id,cursor] of Object.entries(after.cursors||{}))events.push(['cursor',{id,cursor}]);
  const requests=new Map((before.requests||[]).map((r:any)=>[r.id,r]));
  for(const r of after.requests||[]){if(!equal(requests.get(r.id),r))events.push(['request',r]);requests.delete(r.id);}
  for(const id of requests.keys())events.push(['resolved',{id}]);
  const trace=after.trace,old=before.trace;
  if(trace?.version===2){
    if(old?.version!==2||old.runId!==trace.runId)events.push(['traceSnapshot',trace]);
    else {
      const delta:any={...trace};let changed=false;
      for(const [field,removed] of [['agents','removedAgents'],['turns','removedTurns'],['spans','removed']]){
        const previous=new Map((old[field]||[]).map((r:any)=>[r.id,r]));
        delta[field]=(trace[field]||[]).filter((r:any)=>!equal(previous.get(r.id),r));
        const ids=new Set((trace[field]||[]).map((r:any)=>r.id));delta[removed]=[...previous.keys()].filter(id=>!ids.has(id));
        changed ||= !!delta[field].length||!!delta[removed].length;
      }
      if(changed||old.dropped!==trace.dropped||old.modelCalls!==trace.modelCalls)events.push(['trace',delta]);
    }
  }
  return events;
}

// Share one source among viewers. Older engines can cut off large SSE snapshots;
// polling their passive HTTP cache keeps those sessions usable without a restart.
export class BrowserFeed {
  private listeners=new Set<Send>();
  private upstream?:http.ClientRequest;
  private timer?:NodeJS.Timeout;
  private state:any;
  private connecting=false;
  private generation=0;
  private polling:number|undefined;
  constructor(private socketPath:string,private decorate:(data:any)=>any,private interval=5000){}
  current(){return this.state;}
  subscribe(send:Send){
    this.listeners.add(send);
    if(this.listeners.size===1)this.connect();
    else if(this.state)send('snapshot',this.state);
    return ()=>{this.listeners.delete(send);if(!this.listeners.size)this.stop();};
  }
  private emit(type:string,data:any){for(const send of this.listeners)send(type,data);}
  private connect(){
    if(this.connecting||!this.listeners.size)return;this.connecting=true;
    const generation=this.generation;let complete=false;
    const req=this.upstream=http.get({socketPath:this.socketPath,path:'/events'},res=>{
      if(res.statusCode!==200){res.resume();req.destroy();return;}
      res.setEncoding('utf8');const parse=sseFrames(frame=>{const e=eventFrame(frame);if(!e)return;
        if(e.type==='snapshot'){complete=true;this.state=this.decorate(e.data);this.emit('snapshot',this.state);}
        else {this.update(e.type,e.data);this.emit(e.type,e.data);}
      });
      res.on('data',chunk=>{try{parse(chunk);}catch{req.destroy();}});
      res.on('error',()=>req.destroy());res.on('end',()=>req.destroy());
    });
    const initialTimer=setTimeout(()=>{if(!complete)req.destroy();},5000);
    req.setTimeout(45000,()=>req.destroy());req.on('error',()=>{});
    req.once('close',()=>{
      clearTimeout(initialTimer);this.connecting=false;if(generation!==this.generation||!this.listeners.size)return;
      if(!complete){this.state=undefined;void this.poll(generation);}
      else {this.emit('unavailable',{});this.timer=setTimeout(()=>this.connect(),1000);}
    });
  }
  private update(type:string,data:any){
    const state=this.state;if(!state)return;
    state.threads||=[];state.cursors||={};state.requests||=[];
    if(type==='native'){const thread=state.threads.find((t:any)=>t.id===data.params?.threadId);if(thread)applyEvent(thread,data.method,data.params);}
    if(type==='thread'){const index=state.threads.findIndex((t:any)=>t.id===data.id);if(index<0)state.threads.push(data);else state.threads[index]=data;}
    if(type==='main')state.mainId=data.mainId;
    if(type==='cursor')state.cursors[data.id]=data.cursor;
    if(type==='request'){state.requests=state.requests.filter((r:any)=>r.id!==data.id);state.requests.push(data);}
    if(type==='resolved')state.requests=state.requests.filter((r:any)=>r.id!==data.id);
    if(type==='traceSnapshot')state.trace=data;
    if(type==='trace'&&state.trace){
      const trace={...state.trace,...data};
      for(const [field,removed] of [['agents','removedAgents'],['turns','removedTurns'],['spans','removed']]){
        const map=new Map((state.trace[field]||[]).map((r:any)=>[r.id,r]));
        for(const id of data[removed]||[])map.delete(id);for(const row of data[field]||[])map.set(row.id,row);trace[field]=[...map.values()];
      }
      state.trace=trace;
    }
  }
  private readState():Promise<any>{return new Promise((resolve,reject)=>{
    const req=http.get({socketPath:this.socketPath,path:'/state'},res=>{
      let text='';if(res.statusCode!==200){res.resume();reject(new Error('State unavailable'));return;}
      res.setEncoding('utf8');res.on('data',chunk=>{text+=chunk;if(text.length>64_000_000)res.destroy(new Error('State too large'));});
      res.on('error',reject);res.on('end',()=>{try{resolve(this.decorate(JSON.parse(text)));}catch(e){reject(e);}});
    });req.setTimeout(30000,()=>req.destroy(new Error('State timeout')));req.on('error',reject);
  });}
  private async poll(generation:number){
    if(this.polling===generation||generation!==this.generation||!this.listeners.size)return;this.polling=generation;
    try{const data=await this.readState();if(generation!==this.generation)return;
      const changes=stateChanges(this.state,data);this.state=data;
      for(const [type,value] of changes)this.emit(type,value);
    }catch{if(generation===this.generation){this.state=undefined;this.emit('unavailable',{});}}
    finally{if(this.polling===generation)this.polling=undefined;if(generation===this.generation&&this.listeners.size)this.timer=setTimeout(()=>{void this.poll(generation);},this.interval);}
  }
  stop(){this.generation++;clearTimeout(this.timer);this.upstream?.destroy();this.upstream=undefined;this.connecting=false;this.state=undefined;}
}
