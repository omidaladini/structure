import http from 'node:http';
import { dirname } from 'node:path';
import { RuntimeModelReader } from './runtime-model.js';
import { TraceJournal, type TraceDelta, type TraceSnapshot } from './execution-trace.js';
import { applyEvent, type Thread } from './state.js';
import { atomic, jsonFile, localCall } from './io.js';

// Frames, rather than TCP chunks, are the unit of forwarding. This also keeps
// injected trace events from landing inside a native event or split UTF-8 text.
export function sseFrames(deliver:(frame:string)=>void) {
  let pending='';
  return (chunk:string) => {
    pending+=chunk;
    if(pending.length>64_000_000)throw new Error('Event frame too large');
    let end:number;
    while((end=pending.indexOf('\n\n'))>=0){const frame=pending.slice(0,end);pending=pending.slice(end+2);deliver(frame+'\n\n');}
  };
}
export function eventFrame(frame:string):{type:string;data:any}|null {
  const type=/^event: (.+)$/m.exec(frame)?.[1];
  if(!type)return null;
  const lines=frame.split('\n').filter(l=>l.startsWith('data: ')).map(l=>l.slice(6));
  if(!lines.length)return null;
  return {type,data:JSON.parse(lines.join('\n'))};
}
export const encodeEvent=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

// Temporary compatibility for an already-running pre-trace engine. It only
// reads that engine's HTTP cache/event feed: no Codex RPC, prompt, resume, or
// process ownership. Modern engines keep recording in the engine as usual.
export class LegacyTrace {
  private journal=new TraceJournal();
  private modelReader?:RuntimeModelReader;
  private threads=new Map<string,Thread>();
  private requests=new Map<string,any>();
  private upstream?:http.ClientRequest;
  private retry?:NodeJS.Timeout;
  private timers:NodeJS.Timeout[]=[];
  private closed=false;
  private native=false;
  private active=false;
  private polling=false;
  private lastPoll=0;
  private saving=Promise.resolve();
  private listeners=new Set<(type:string,data:TraceDelta|TraceSnapshot)=>void>();
  constructor(private socketPath:string,private file:string){}
  async start(){
    try{const saved=await jsonFile(this.file);if(saved?.version===2)this.journal=new TraceJournal(saved);}catch(e){console.error('Compatibility trace history:',String(e));}
    this.modelReader=new RuntimeModelReader(dirname(dirname(this.file)),this.journal);
    this.connect();
    this.timers.push(setInterval(()=>{if(this.active){const delta=this.journal.drain(Date.now());if(delta)this.broadcast('trace',delta);}},150));
    this.timers.push(setInterval(()=>{void this.poll();if(this.active)this.modelReader?.poll();},1000));
    this.timers.push(setInterval(()=>{if(this.active)void this.save();},5000));
  }
  listen(fn:(type:string,data:TraceDelta|TraceSnapshot)=>void){this.listeners.add(fn);return()=>this.listeners.delete(fn);}
  private broadcast(type:string,data:TraceDelta|TraceSnapshot){for(const fn of this.listeners)fn(type,data);}
  decorate(data:any){
    if(data.trace?.version===2){if(!this.native)this.snapshot(data);return data;}
    if(!this.active)this.snapshot(data);
    return this.active?{...data,trace:this.journal.snapshot(Date.now())}:data;
  }
  private snapshot(data:any){
    if(data.trace?.version===2){
      this.native=true;this.active=false;this.modelReader?.close();this.upstream?.destroy();
      for(const timer of this.timers)clearInterval(timer);this.timers=[];
      return;
    }
    if(!Array.isArray(data.threads))return;
    if(!this.active&&this.journal.spans.size===0&&data.activity){this.modelReader?.close();this.journal=new TraceJournal(data.activity);this.modelReader=new RuntimeModelReader(dirname(dirname(this.file)),this.journal);}
    this.active=true;
    const changed=this.journal.runId!==data.mainId;
    if(changed&&this.journal.runId)this.journal.close(Date.now(),true);
    this.journal.select(data.mainId||null);
    this.threads=new Map(data.threads.map((t:Thread)=>[t.id,t]));
    this.requests=new Map((data.requests||[]).map((r:any)=>[String(r.id),r]));
    for(const thread of this.threads.values())this.journal.reconcile(thread,Date.now(),[...this.requests.values()]);
    if(changed)this.broadcast('traceSnapshot',this.journal.snapshot(Date.now()));
  }
  private receive(type:string,data:any){
    if(type==='snapshot'){this.snapshot(data);return;}
    if(!this.active)return;
    if(type==='main'){
      if(data.mainId!==this.journal.runId){this.journal.close(Date.now(),true);this.journal.select(data.mainId);this.broadcast('traceSnapshot',this.journal.snapshot(Date.now()));}
      return;
    }
    if(type==='thread'){this.threads.set(data.id,data);this.journal.reconcile(data,Date.now(),[...this.requests.values()]);}
    if(type==='native'){
      this.journal.ingest(data.method,data.params,Date.now());
      const thread=this.threads.get(data.params.threadId);
      if(thread){applyEvent(thread,data.method,data.params);this.journal.reconcile(thread,Date.now(),[...this.requests.values()],[],false);}
    }
    if(type==='request'||type==='resolved'){
      if(type==='request')this.requests.set(String(data.id),data);else this.requests.delete(String(data.id));
      for(const thread of this.threads.values())this.journal.reconcile(thread,Date.now(),[...this.requests.values()],[],false);
    }
  }
  private connect(){
    if(this.closed||this.native)return;
    const upstream=this.upstream=http.get({socketPath:this.socketPath,path:'/events'},res=>{
      if(res.statusCode!==200){res.resume();upstream.destroy();return;}
      res.setEncoding('utf8');
      const parse=sseFrames(frame=>{const event=eventFrame(frame);if(event)this.receive(event.type,event.data);});
      res.on('data',chunk=>{try{parse(chunk);}catch(e){console.error('Compatibility trace stream:',String(e));upstream.destroy();}});
      res.on('error',()=>upstream.destroy());
    });
    upstream.setTimeout(45000,()=>upstream.destroy());upstream.on('error',()=>{});
    upstream.once('close',()=>{void this.recover();});
  }
  private async recover(){
      if(this.closed||this.native)return;
      // A large initial frame may be cut off before its version is visible.
      // Probe the passive cache once so modern engines retire this adapter.
      if(!this.active){try{const data=await localCall(this.socketPath,'/state');if(!this.closed)this.snapshot(data);}catch{}}
      if(this.closed||this.native)return;
      for(const id of this.threads.keys())this.journal.unavailable(id,Date.now());
      if(this.active)void this.save();
      this.retry=setTimeout(()=>this.connect(),5000);
  }
  private async poll(){
    if(!this.active||this.polling||this.closed||Date.now()-this.lastPoll<5000)return;
    this.lastPoll=Date.now();
    this.polling=true;const run=this.journal.runId;
    try{const state=await localCall(this.socketPath,'/state');if(!this.closed&&run===this.journal.runId&&state.mainId===run)this.snapshot(state);}catch{}finally{this.polling=false;}
  }
  private save(){
    const snapshot=this.journal.snapshot(Date.now(),true);
    this.saving=this.saving.then(()=>atomic(this.file,snapshot)).catch(e=>console.error('Compatibility trace save:',String(e)));
    return this.saving;
  }
  async stop(){
    this.closed=true;this.modelReader?.close();clearTimeout(this.retry);for(const timer of this.timers)clearInterval(timer);this.upstream?.destroy();
    if(this.active){for(const id of this.threads.keys())this.journal.unavailable(id,Date.now());await this.save();}
  }
}
