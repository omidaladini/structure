import { stateChanges } from './browser-feed.js';
import { BrowserFeed } from './browser-feed.js';
import { HistoryCache } from './history-cache.js';
import type { Thread } from './state.js';
type Send=(type:string,data:any)=>void;

// One local engine feed and one history index, shared by all browser viewers.
export class HistoryFeed {
  private listeners=new Set<Send>();
  private activityListeners=new Set<Send>();
  private unsubscribe?:()=>void;
  private state:any;
  private projected=new Map<string,any>();
  private dirty=new Set<string>();
  private timer?:NodeJS.Timeout;
  constructor(private source:BrowserFeed,readonly cache:HistoryCache){}
  private start(){this.unsubscribe??=this.source.subscribe((type,data)=>this.receive(type,data));}
  private publishThread(id:string){
    const thread=this.state?.threads?.find((t:Thread)=>t.id===id);if(!thread)return;
    this.cache.ingest(thread,this.state.cursors?.[id]);
    const next=id===this.state.mainId?this.cache.thread(id):{...thread,turns:[],partial:true};
    const old=this.projected.get(id);this.projected.set(id,next);
    if(!old){for(const send of this.listeners)send('thread',next);return;}
    for(const [type,data] of stateChanges({mainId:id,ready:true,threads:[old]},{mainId:id,ready:true,threads:[next]}))for(const send of this.listeners)send(type,data);
  }
  private receive(type:string,data:any){
    const state=this.source.current();
    this.state=state;
    if(type==='snapshot'){
      for(const thread of state.threads||[])this.cache.ingest(thread,state.cursors?.[thread.id]);
      const snapshot=this.snapshot();this.projected=new Map(snapshot.threads.map((t:Thread)=>[t.id,t]));for(const send of this.listeners)send('snapshot',snapshot);
      if(state.trace)for(const send of this.activityListeners)send('traceSnapshot',state.trace);
      return;
    }
    if(type==='trace'||type==='traceSnapshot'){for(const send of this.activityListeners)send(type,data);return;}
    const id=type==='thread'||type==='threadPatch'?data.id:type==='native'?data.params?.threadId:type==='cursor'?data.id:null;
    if(id){
      if(type==='native'){
        this.dirty.add(id);
        this.timer??=setTimeout(()=>{this.timer=undefined;for(const id of this.dirty)this.publishThread(id);this.dirty.clear();},100);
      }else this.publishThread(id);
      return;
    }
    for(const send of this.listeners)send(type,data);
  }
  snapshot(){
    const state=this.state||{};
    return {app:state.app,ready:state.ready,mainId:state.mainId,capabilities:{...state.capabilities,history:true},requests:state.requests||[],
      threads:(state.threads||[]).map((t:Thread)=>t.id===state.mainId?this.cache.thread(t.id):{...t,turns:[],partial:true}),
      cursors:Object.fromEntries((state.threads||[]).map((t:Thread)=>[t.id,t.id===state.mainId?this.cache.thread(t.id).historyCursor:null]))};
  }
  subscribe(send:Send,activity=false){
    const listeners=activity?this.activityListeners:this.listeners;
    const wasRunning=!!this.unsubscribe;listeners.add(send);this.start();
    if(wasRunning&&this.state){if(activity){if(this.state.trace)send('traceSnapshot',this.state.trace);}else send('snapshot',this.snapshot());}
    return ()=>{listeners.delete(send);if(!this.listeners.size&&!this.activityListeners.size){this.unsubscribe?.();this.unsubscribe=undefined;this.state=undefined;clearTimeout(this.timer);this.timer=undefined;this.dirty.clear();}};
  }
  allowed(id:unknown){
    if(typeof id!=='string')throw Error('Unknown conversation');
    const threads=new Map<string,Thread>((this.state?.threads||[]).map((t:Thread)=>[t.id,t]));
    const seen=new Set<string>();let current=threads.get(id);
    while(current&&!seen.has(current.id)){
      if(current.id===this.state?.mainId)return id;
      seen.add(current.id);current=threads.get(current.parentThreadId||'');
    }
    throw Error('Unknown conversation');
  }
  observe(thread:Thread,cursor?:string|null){this.cache.ingest(thread,cursor);return this.cache.thread(thread.id);}
  stop(){clearTimeout(this.timer);this.dirty.clear();this.unsubscribe?.();this.unsubscribe=undefined;this.source.stop();}
}
