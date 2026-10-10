import {accountTurn,displayCategory,evidence,executionState,isPoint,normalizeSpan,stateLabels,timingDuration} from '../src/web/trace-semantics.js';
import {StableLanes,semanticMarks,geometry,zoomWindow,density} from './trace-layout.js';
import type {TraceAgent,TraceSpan,TraceTurn,TraceSnapshot,TraceDelta,Category} from '../src/web/execution-trace.js';
const make=<K extends keyof HTMLElementTagNameMap>(tag:K,cls='',text='')=>{const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;};
export const duration=(ms:number)=>{ms=Math.max(0,ms);return ms<1?`${ms.toFixed(2)}ms`:ms<1000?`${Math.round(ms)}ms`:ms<60000?`${(ms/1000).toFixed(ms<10000?1:0)}s`:ms<3600000?`${Math.floor(ms/60000)}m ${Math.floor(ms/1000)%60}s`:`${Math.floor(ms/3600000)}h ${Math.floor(ms/60000)%60}m`;};
const axisTime=(at:number,width:number)=>width<10000?new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3}):width>=86400000?new Date(at).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):clock(at);
const clock=(at:number)=>new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const labels:Record<Category,string>={llm:'Model output',tool:'Tool / command',agent:'Agents',user:'User input',waiting:'Waiting',error:'Error',unknown:'Unknown'};
const color:Record<Category,string>={llm:'model',tool:'tool',agent:'agent',user:'input',waiting:'idle',error:'error',unknown:'unknown'};
const elapsed=(s:TraceSpan,now:number)=>timingDuration(s,now)??0;
const spanDuration=(s:TraceSpan,now:number)=>isPoint(s)?'Event':duration(elapsed(s,now));
// Open operations sort after every completed operation; no predicted times.
const executionOrder=(a:TraceSpan,b:TraceSpan)=>(a.end??Infinity)-(b.end??Infinity)||a.start-b.start||a.id.localeCompare(b.id);
const ROW_HEIGHT=46;
const modelCount=(spans:TraceSpan[])=>spans.filter(s=>s.metadata.modelRequest).length;
const toolCount=(spans:TraceSpan[])=>new Set(spans.filter(s=>s.metadata.toolCall).map(s=>s.metadata.operationId||s.id)).size;
type TraceRow={id:string;span?:TraceSpan;turnId?:string;label?:string;count?:number};
type AgentView={el:HTMLElement;name:HTMLButtonElement;status:HTMLElement;stats:HTMLElement;track:HTMLElement;bars:Map<string,HTMLButtonElement>;detail:HTMLElement;list:HTMLElement;canvas:HTMLElement;rows:Map<string,HTMLElement>;items:TraceSpan[];entries:TraceRow[];allocation:StableLanes};
export class ActivityView {
  visible=false;
  private agents=new Map<string,TraceAgent>();private spans=new Map<string,TraceSpan>();private turns=new Map<string,TraceTurn>();
  private runId:string|null=null;private revision=-1;private dropped=0;private expanded=new Set<string>();private selected:string|null=null;
  private online=false;private offset=0;private frozen=Date.now();private end:number|null=null;private window=300000;private full=false;private scheduled=false;
  private panel=document.getElementById('activity-panel')!;
  private chart=make('div','trace-chart');private lanes=make('div','trace-agents');private views=new Map<string,AgentView>();
  private summary=make('p','trace-summary');private summaryTrack=make('div','trace-minimap');private minimap=make('canvas');private minimapWindow=make('div','minimap-window');private minimapCaption=make('span','minimap-caption');
  private workspace=make('div','trace-workspace');private tooltip=make('div','trace-tooltip');private errorButton=make('button','quiet-button trace-errors');private previousError=make('button','icon-button','‹');private nextError=make('button','icon-button','›');
  private inspectRequested=false;private contexts=new Set<string>();private focusRow:string|null=null;private cachedMinimap='';
  private status=make('span','monitor-connection');private live=make('button','quiet-button','Jump to Live');private range=make('select');
  private axis=make('div','trace-axis');private inspector=make('section','activity-inspector');private note=make('p','monitor-note');private empty=make('p','monitor-empty','No execution spans recorded yet.');
  private inspectSignature='';private accounting=make('section','turn-accounting');private accountingKey='';private counter=0;private following=true;private followRequested=false;
  private reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
  private scrollPositions=new WeakMap<HTMLElement,number>();
  constructor(private onChat:(id:string)=>void){
    const heading=make('div','monitor-heading'),title=make('div');title.append(make('p','eyebrow','CODEX / EXECUTION TRACE'),make('h1','','Activity'));
    const back=make('button','quiet-button','Back to chat ↗');back.onclick=()=>onChat('');heading.append(title,back);
    const toolbar=make('div','monitor-toolbar');this.range.setAttribute('aria-label','Trace time window');
    for(const [v,l] of [['60000','1 minute'],['300000','5 minutes'],['900000','15 minutes'],['3600000','1 hour'],['full','Full run']]){const option=make('option','',l);option.value=v;this.range.append(option);}
    this.range.value=String(this.window);this.range.onchange=()=>{this.full=this.range.value==='full';if(!this.full)this.window=+this.range.value;this.schedule();};
    const previous=make('button','icon-button','‹'),next=make('button','icon-button','›');previous.setAttribute('aria-label','Pan earlier');next.setAttribute('aria-label','Pan later');
    previous.onclick=()=>this.pan(-.5);next.onclick=()=>this.pan(.5);
    const zoomIn=make('button','icon-button','+'),zoomOut=make('button','icon-button','−');zoomIn.setAttribute('aria-label','Zoom in');zoomOut.setAttribute('aria-label','Zoom out');zoomIn.onclick=()=>this.zoom(.5,.5);zoomOut.onclick=()=>this.zoom(2,.5);
    this.live.onclick=()=>{this.end=null;this.following=true;this.followRequested=true;this.schedule();};this.live.title='Follow Now and scroll to the latest operations';toolbar.append(this.status,previous,next,zoomIn,zoomOut,this.range,this.live);
    const legend=make('div','activity-legend');for(const [kind,label] of Object.entries(labels)){const item=make('span','legend-item');item.append(make('i','state-'+color[kind as Category]),document.createTextNode(label));legend.append(item);}
    const overview=make('div','trace-overview');overview.append(make('span','trace-overview-label','Codex session'),this.summaryTrack);
    this.axis.append(make('span','','AGENT / OPERATION'),make('div','axis-times'));for(let i=0;i<5;i++)this.axis.lastElementChild!.append(make('span'));
    this.chart.append(this.axis,this.lanes,this.empty);
    this.workspace.append(this.chart,this.inspector);this.panel.append(heading,this.summary,toolbar,legend,overview,this.workspace,this.note,this.tooltip);
    this.inspector.setAttribute('aria-label','Operation details');this.tooltip.hidden=true;this.tooltip.setAttribute('role','tooltip');this.tooltip.id='trace-tooltip';
    this.minimapWindow.dataset.mode='move';for(const side of ['start','end']){const handle=make('button','minimap-handle '+side);handle.dataset.mode=side;handle.setAttribute('aria-label','Resize visible range '+side);handle.onkeydown=event=>{if(!['ArrowLeft','ArrowRight'].includes(event.key))return;event.preventDefault();const b=this.bounds(),step=b.width*.1*(event.key==='ArrowLeft'?-1:1);this.navigate(side==='start'?b.start+step:b.start,side==='end'?b.end+step:b.end);};this.minimapWindow.append(handle);}
    this.summaryTrack.append(this.minimap,this.minimapWindow);this.summaryTrack.tabIndex=0;this.summaryTrack.setAttribute('aria-label','Session minimap: click or drag to navigate; arrow keys to pan');this.summaryTrack.onkeydown=event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();this.pan(event.key==='ArrowLeft'?-.5:.5);}};this.setupMinimap();
    overview.firstElementChild!.append(this.minimapCaption);
    this.errorButton.onclick=()=>this.navigateError(0);this.previousError.setAttribute('aria-label','Previous error');this.nextError.setAttribute('aria-label','Next error');this.previousError.onclick=()=>this.navigateError(-1);this.nextError.onclick=()=>this.navigateError(1);toolbar.insertBefore(this.errorButton,this.range);toolbar.insertBefore(this.previousError,this.range);toolbar.insertBefore(this.nextError,this.range);
    new ResizeObserver(()=>this.schedule()).observe(this.chart);new ResizeObserver(()=>this.panel.style.setProperty('--toolbar-height',toolbar.offsetHeight+'px')).observe(toolbar);matchMedia('(prefers-color-scheme: dark)').addEventListener('change',()=>{this.cachedMinimap='';this.schedule();});
    // Input pauses following before the browser scrolls. Scroll events also catch
    // scrollbar dragging; our own writes are recorded separately below.
    this.panel.addEventListener('wheel',event=>{if(!event.ctrlKey&&event.deltaY<0)this.pauseFollow();},{passive:true});
    this.panel.addEventListener('touchmove',()=>this.pauseFollow(),{passive:true});
    this.panel.addEventListener('keydown',event=>{if(['ArrowUp','PageUp','Home'].includes(event.key))this.pauseFollow();});
    this.panel.addEventListener('scroll',()=>this.observeScroll(this.panel),{passive:true});
    this.chart.addEventListener('wheel',event=>{if(!event.ctrlKey)return;event.preventDefault();const track=(event.target as HTMLElement).closest('.trace-track')||this.views.values().next().value?.track||this.chart;const rect=track.getBoundingClientRect();this.zoom(event.deltaY>0?1.3:1/1.3,Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)));},{passive:false});
    setInterval(()=>{if(!this.visible||document.hidden)return;this.tick();if(++this.counter%5===0&&this.end===null)this.schedule();},1000);
  }
  replace(snapshot?:TraceSnapshot){if(!snapshot||snapshot.version!==2)return;if(this.runId!==snapshot.runId){this.expanded.clear();this.contexts.clear();for(const v of this.views.values())v.allocation=new StableLanes();this.selected=null;this.end=null;this.following=true;this.followRequested=true;}
    this.runId=snapshot.runId;this.revision=snapshot.revision;this.offset=snapshot.at-Date.now();this.frozen=snapshot.at;this.dropped=snapshot.dropped;
    this.agents=new Map(snapshot.agents.map(a=>[a.id,a]));this.turns=new Map(snapshot.turns.map(t=>[t.id,t]));this.spans=new Map(snapshot.spans.map(s=>[s.id,normalizeSpan(s)]));this.schedule();}
  update(delta:TraceDelta){if(delta.runId!==this.runId||delta.revision<=this.revision)return;this.revision=delta.revision;this.offset=delta.at-Date.now();this.frozen=delta.at;this.dropped=delta.dropped;
    for(const a of delta.agents)this.agents.set(a.id,a);for(const t of delta.turns)this.turns.set(t.id,t);for(const s of delta.spans)this.spans.set(s.id,normalizeSpan(s));for(const id of delta.removed)this.spans.delete(id);for(const id of delta.removedAgents||[])this.agents.delete(id);for(const id of delta.removedTurns||[])this.turns.delete(id);this.schedule();}
  setOnline(value:boolean){if(this.online&&!value)this.frozen=this.now();this.online=value;this.schedule();}
  now(){return this.online?Date.now()+this.offset:this.frozen;}
  show(){this.visible=true;this.panel.hidden=false;this.followRequested=this.follows();this.schedule();}
  hide(){this.visible=false;this.panel.hidden=true;}
  private follows(){return this.end===null&&this.following;}
  private pauseFollow(){if(!this.following)return;this.following=false;this.followRequested=false;this.tick();}
  private observeScroll(el:HTMLElement){const previous=this.scrollPositions.get(el);if(previous!==undefined&&el.scrollTop<previous-1)this.pauseFollow();this.scrollPositions.set(el,el.scrollTop);}
  private scrollTo(el:HTMLElement,top:number){el.scrollTop=top;this.scrollPositions.set(el,el.scrollTop);}
  private selectSpan(id:string){this.pauseFollow();if(this.end===null)this.end=this.now();this.selected=id;this.inspectRequested=true;this.schedule();}
  private sessionBounds(){const now=this.now(),starts=[...this.agents.values()].map(a=>a.start);return {start:Math.min(...starts,...[...this.spans.values()].map(s=>s.start),now),end:now};}
  private navigate(start:number,end:number){if(end<=start)return;this.following=false;this.followRequested=false;this.full=false;this.window=end-start;this.end=end;this.range.value=String(this.window);this.schedule();}
  private reveal(id:string){const s=this.spans.get(id);if(!s)return;this.selectSpan(id);this.expanded.add(s.agentId);this.contexts.delete(s.agentId+'/'+(s.turnId||'unassigned'));this.focusRow=id;const b=this.bounds();if(s.start<b.start||s.start>b.end){const width=Math.max(1000,Math.min(this.window,300000));this.navigate(s.start-width*.3,s.start+width*.7);}this.schedule();}
  private errors(){return [...this.spans.values()].filter(s=>s.status==='error'||s.category==='error').sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));}
  private navigateError(direction:number){const errors=this.errors();if(!errors.length)return;const index=errors.findIndex(s=>s.id===this.selected),next=direction===0?errors.length-1:index<0?(direction<0?errors.length-1:0):Math.max(0,Math.min(errors.length-1,index+direction));this.reveal(errors[next].id);}

  private schedule(){if(!this.visible||this.scheduled)return;this.scheduled=true;requestAnimationFrame(()=>{this.scheduled=false;this.render();});}
  private bounds(){const now=this.now(),end=this.end??now;const first=this.sessionBounds().start;const width=this.full?Math.max(1000,end-first):this.window;return {start:end-width,end,width,now};}
  private pan(f:number){const b=this.bounds();this.full=false;this.window=b.width;this.range.value='';this.end=Math.min(this.now(),b.end+f*b.width);this.schedule();}
  private zoom(f:number,at:number){const b=this.bounds(),w=zoomWindow(b,f,at);this.navigate(w.start,w.end);}
  private visibleSpans(spans:TraceSpan[]){const {start,end,now}=this.bounds();return spans.filter(s=>s.start<=end&&(s.end??now)>=start);}
  private tick(){
    const b=this.bounds();this.chart.style.setProperty('--trace-start',String(b.start));this.chart.style.setProperty('--trace-now',String(b.now));this.chart.style.setProperty('--trace-ms',String(b.width));this.chart.style.setProperty('--trace-scale',(100/b.width).toFixed(12)+'%');
    this.status.textContent=!this.online?'Disconnected · paused':this.end===null?(this.following?'Live · following':'Live · scroll paused'):'History · '+clock(b.end);this.status.classList.toggle('online',this.online&&this.end===null);this.live.classList.toggle('active',this.follows());this.live.setAttribute('aria-pressed',String(this.follows()));
    [...this.axis.lastElementChild!.children].forEach((node,i)=>node.textContent=i===4&&this.end===null?'NOW':axisTime(b.start+b.width*i/4,b.width));
    const all=[...this.spans.values()].filter(s=>!s.metadata.duplicateOf),open=all.filter(s=>s.end===null&&!isPoint(s)),active=new Set(open.map(s=>s.agentId)),errors=all.filter(s=>s.status==='error').length;
    const turns=[...this.turns.values()],running=open.length>0||turns.some(t=>t.end===null&&t.status==='inProgress');const end=running?b.now:Math.max(...turns.map(t=>t.end||t.start),...all.map(s=>s.end||s.start),b.start);
    const start=this.sessionBounds().start;
    this.summary.textContent=`${running?'Running':turns.length?'Completed / idle':'Ready'} · ${duration(end-start)} · ${this.agents.size} agent${this.agents.size===1?'':'s'} · ${active.size} active · ${toolCount(all)} observed tools · Model requests ${modelCount(all)||'—'} observed`;
    const errorSpans=this.errors(),inView=this.visibleSpans(errorSpans).length;this.errorButton.textContent=`${errorSpans.length} errors ${this.dropped?'retained':'session'} · ${inView} in view`;this.errorButton.disabled=!errorSpans.length;const ei=errorSpans.findIndex(s=>s.id===this.selected);this.previousError.disabled=!errorSpans.length||ei===0;this.nextError.disabled=!errorSpans.length||ei===errorSpans.length-1;this.drawMinimap();
    this.renderAccounting();
    this.summary.title='Counts cover retained observations. Model request counts cover requests observed in local runtime logs.';
    for(const [id,v] of this.views){const current=open.filter(s=>s.agentId===id),latest=current.sort((a,b)=>a.start-b.start).at(-1);v.status.textContent=current.length?`${current.length>1?current.length+' overlapping · ':''}${[...new Set(current.map(s=>stateLabels[executionState(s)]))].join(' + ')} · ${duration(b.now-latest!.start)}`:this.agents.get(id)?.status||'Unknown';
      for(const [spanId,row] of v.rows){const s=this.spans.get(spanId);if(s?.end===null)row.querySelector('.trace-duration')!.textContent=spanDuration(s,b.now);}
    }
    const selected=this.selected&&this.spans.get(this.selected);const elapsedNode=this.inspector.querySelector('.inspector-duration');if(selected&&elapsedNode)elapsedNode.textContent=spanDuration(selected,b.now);
  }
  private bars(track:HTMLElement,map:Map<string,HTMLButtonElement>,items:TraceSpan[],allocation:StableLanes){
    const bounds=this.bounds(),pixels=track.clientWidth||600,marks=semanticMarks(items,allocation.assign(items),bounds,pixels,bounds.now),keep=new Set<string>();
    track.style.height=Math.max(48,(Math.max(-1,...marks.map(m=>m.lane))+1)*23+6)+'px';track.parentElement!.classList.toggle('dense-concurrency',track.clientHeight>210);
    for(const mark of marks){keep.add(mark.id);let bar=map.get(mark.id);if(!bar){bar=make('button','trace-bar');bar.dataset.span=mark.id;map.set(mark.id,bar);track.append(bar);}
      const s=mark.spans[0],group=mark.spans.length>1;bar.dataset.count=String(mark.spans.length);bar.dataset.lane=String(mark.lane);
      bar.className=`trace-bar state-${color[mark.category]} ${group?'trace-cluster':''} ${mark.errors?'trace-failed':''} ${mark.spans.some(s=>s.end===null)?'ongoing':''} ${s.timing==='unavailable'?'trace-untimed':''}`;
      bar.style.top=(mark.lane*23+3)+'px';bar.style.height='18px';this.position(bar,{...s,start:mark.start,end:group?mark.end:s.end,...(group?{evidence:{...evidence(s),shape:'span' as const}}:{})});
      const ink=bar.querySelector<HTMLElement>('.trace-ink')!;
      if(group){const width=Math.max(1,mark.end-mark.start),paint=`var(--activity-${color[mark.category]})`,stops=mark.intervals.flatMap(i=>{const a=(i.start-mark.start)/width*100,b=Math.min(100,Math.max((i.end-mark.start)/width*100,a+(i.end===i.start?100/Math.max(1,width*pixels/bounds.width):0)));return [`transparent ${a}%`,`${paint} ${a}%`,`${paint} ${b}%`,`transparent ${b}%`];});ink.style.backgroundImage=`linear-gradient(to right,${stops.join(',')})`;ink.style.backgroundColor='transparent';}else{ink.style.backgroundImage='';ink.style.backgroundColor='';}
      const label=group?`${mark.spans.length} ${mark.category==='tool'?'tools':labels[mark.category].toLowerCase()+' spans'}`:this.label(s);const width=geometry({...s,start:mark.start,end:mark.end},bounds,pixels,bounds.now).width;
      ink.textContent=width>Math.max(65,Math.min(150,label.length*5))?label+(group?'':` · ${spanDuration(s,bounds.now)}`):'';
      bar.setAttribute('aria-label',group?label+(mark.errors?` · ${mark.errors} errors`:''):this.tooltipText(s));bar.setAttribute('aria-pressed',String(mark.spans.some(s=>s.id===this.selected)));
      bar.onclick=event=>{event.stopPropagation();if(group){const width=Math.max(1,mark.end-mark.start);this.navigate(mark.start-width*.15,mark.end+width*.15);}else this.selectSpan(s.id);};
      this.bindTooltip(bar,()=>group?`${label} · ${mark.errors} errors
${new Date(mark.start).toISOString()}
Click to zoom into individual operations`:this.tooltipText(this.spans.get(s.id)||s));
    }
    for(const [id,bar] of map)if(!keep.has(id)){bar.remove();map.delete(id);}
  }
  private setupMinimap(){
    this.summaryTrack.onpointerdown=event=>{
      if(event.button!==0)return;event.preventDefault();this.pauseFollow();
      const rect=this.summaryTrack.getBoundingClientRect(),session=this.sessionBounds(),b=this.bounds(),width=Math.max(1,session.end-session.start),at=(x:number)=>session.start+Math.max(0,Math.min(1,(x-rect.left)/rect.width))*width;
      const mode=(event.target as HTMLElement).dataset.mode||'jump',origin=event.clientX,initial={start:b.start,end:b.end};
      if(mode==='jump'){const size=Math.min(b.width,width),start=Math.max(session.start,Math.min(session.end-size,at(origin)-size/2));initial.start=start;initial.end=start+size;this.navigate(initial.start,initial.end);}
      this.summaryTrack.setPointerCapture(event.pointerId);
      this.summaryTrack.onpointermove=e=>{const delta=(e.clientX-origin)/rect.width*width;if(mode==='start')this.navigate(Math.max(session.start,Math.min(initial.end-1,initial.start+delta)),initial.end);else if(mode==='end')this.navigate(initial.start,Math.min(session.end,Math.max(initial.start+1,initial.end+delta)));else{const size=initial.end-initial.start,start=Math.max(session.start,Math.min(session.end-size,initial.start+delta));this.navigate(start,start+size);}};
      const finish=()=>{this.summaryTrack.onpointermove=null;this.schedule();};this.summaryTrack.onpointerup=finish;this.summaryTrack.onpointercancel=finish;
    };
  }
  private drawMinimap(){
    const session=this.sessionBounds(),b=this.bounds(),width=Math.max(1,session.end-session.start),pixels=Math.round(this.summaryTrack.clientWidth),key=`${this.revision}/${pixels}/${Math.floor(b.now/5000)}`;
    const left=Math.max(0,(b.start-session.start)/width*100),right=Math.min(100,(b.end-session.start)/width*100);this.minimapWindow.classList.toggle('narrow',(right-left)/100*pixels<20);this.minimapWindow.style.left=left+'%';this.minimapWindow.style.width=Math.max(0,right-left)+'%';this.minimapWindow.title=`${new Date(b.start).toISOString()} → ${new Date(b.end).toISOString()}`;
    this.minimapCaption.textContent=` · ${duration(width)} · ${new Date(session.start).toLocaleDateString()}`;
    if(key===this.cachedMinimap||!pixels)return;this.cachedMinimap=key;const dpr=devicePixelRatio||1;this.minimap.width=pixels*dpr;this.minimap.height=34*dpr;const ctx=this.minimap.getContext('2d')!;ctx.scale(dpr,dpr);const styles=getComputedStyle(this.panel),data=density([...this.spans.values()].filter(s=>!s.metadata.duplicateOf),session,b.now,Math.min(512,pixels)),max=Math.max(1,...data.counts),step=pixels/data.counts.length;
    for(let i=0;i<data.counts.length;i++){if(!data.counts[i])continue;const h=4+Math.log1p(data.counts[i])/Math.log1p(max)*24;let y=34;for(const [category,counts] of Object.entries(data.states)){if(!counts![i])continue;const part=h*counts![i]/data.counts[i];ctx.fillStyle=styles.getPropertyValue('--activity-'+color[category as Category]);ctx.globalAlpha=.8;ctx.fillRect(i*step,y-part,Math.max(1,step-1),part);y-=part;}}ctx.globalAlpha=1;
    ctx.fillStyle=styles.getPropertyValue('--activity-error');for(const i of data.errors)ctx.fillRect(i*step,0,2,34);
    const oldest=Math.min(...[...this.spans.values()].map(s=>s.start),b.now),missing=Math.max(0,(oldest-session.start)/width*pixels);
    if(this.dropped&&missing>1){ctx.save();ctx.beginPath();ctx.rect(0,0,missing,34);ctx.clip();ctx.strokeStyle=styles.getPropertyValue('--activity-unknown');ctx.globalAlpha=.4;for(let x=-34;x<missing;x+=8){ctx.beginPath();ctx.moveTo(x,34);ctx.lineTo(x+34,0);ctx.stroke();}ctx.restore();}
    this.summaryTrack.title='Full session activity density; red marks are errors.'+(this.dropped?' Hatched history has no retained detail.':' Empty areas have no recorded spans.');
  }
  private tooltipText(s:TraceSpan){return `${this.label(s)} · ${stateLabels[executionState(s)]}
${new Date(s.start).toISOString()}
${spanDuration(s,this.now())} · ${s.status}
${this.agents.get(s.agentId)?.name||s.agentId} · Turn ${s.turnId||'unavailable'}${isPoint(s)?' · event timestamp; duration unavailable':''} · ${evidence(s).quality}`;}
  private bindTooltip(el:HTMLElement,text:()=>string){const show=(event?:PointerEvent)=>{this.tooltip.textContent=text();this.tooltip.hidden=false;const rect=el.getBoundingClientRect();this.tooltip.style.left=Math.max(8,Math.min(innerWidth-320,event?.clientX??rect.left))+'px';this.tooltip.style.top=Math.max(8,Math.min(innerHeight-145,(event?.clientY??rect.top)+18))+'px';};el.onpointerenter=show;el.onpointermove=show;el.onpointerleave=()=>this.tooltip.hidden=true;el.onfocus=()=>show();el.onblur=()=>this.tooltip.hidden=true;el.setAttribute('aria-describedby','trace-tooltip');}
  private label(s:TraceSpan){if(s.kind==='modelWait')return 'Model request in flight';if(s.kind==='modelPreparation')return 'Preparing request (observed markers)';if(s.kind==='modelToolCall')return 'Tool-call output lifecycle';if(s.kind==='modelResponse')return 'Response output lifecycle';if(s.kind==='reasoningOutput'||s.kind==='modelReasoning')return 'Reasoning output observed';const names=s.relatedAgentIds.map(id=>this.agents.get(id)?.name||id.slice(-6));return names.length&&['agentSpawn','agentWait','agentMessageSend'].includes(s.kind)?({agentSpawn:'Spawn ',agentWait:'Wait for ',agentMessageSend:'Message '} as Record<string,string>)[s.kind]+names.join(', '):s.label;}
  private position(bar:HTMLElement,s:TraceSpan){
    let ink=bar.querySelector<HTMLElement>('.trace-ink');if(!ink){ink=make('i','trace-ink');bar.append(ink);}
    const point=isPoint(s);bar.classList.toggle('point-event',point);if(point)s={...s,end:s.start};
    const track=bar.parentElement!;track.style.setProperty('--track-width',track.clientWidth+'px');track.style.setProperty('--pixel-scale','calc(var(--track-width) / var(--trace-ms))');
    const left=`max(0px, calc((${s.start} - var(--trace-start)) * var(--pixel-scale)))`,right=`min(var(--track-width), calc((${s.end??'var(--trace-now)'} - var(--trace-start)) * var(--pixel-scale)))`,hit=`min(calc(var(--track-width) - 10px), ${left})`;
    bar.style.left=hit;bar.style.width=`max(10px, calc(${right} - ${left}))`;ink.style.left=`calc(${left} - ${hit})`;ink.style.width=`max(1px, calc(${right} - ${left}))`;bar.style.setProperty('--bar-color',`var(--activity-${color[displayCategory(s)]})`);bar.classList.toggle('point-event',s.end===s.start);
  }
  private render(){if(!this.visible)return;
    const explicitFollow=this.followRequested;let followPage=explicitFollow;this.followRequested=false;
    const anchorEl=[...this.views.values()].find(v=>v.el.getBoundingClientRect().bottom>this.panel.getBoundingClientRect().top);const anchor=anchorEl?.el.getBoundingClientRect().top;
    const all=[...this.spans.values()].filter(s=>!s.metadata.duplicateOf);this.empty.hidden=!!all.length;
    const ids=new Set<string>();
    for(const agent of [...this.agents.values()].sort((a,b)=>Number(!!a.parentId)-Number(!!b.parentId)||a.start-b.start||a.id.localeCompare(b.id))){
      ids.add(agent.id);let v=this.views.get(agent.id);
      if(!v){const el=make('section','trace-agent'),head=make('div','trace-agent-head'),label=make('div','trace-agent-label'),name=make('button','timeline-name'),status=make('span','timeline-status'),stats=make('span','trace-counts'),track=make('div','trace-track'),detail=make('div','trace-expanded'),list=make('div','trace-virtual'),canvas=make('div','trace-rows');
        name.onclick=()=>{this.expanded.has(agent.id)?this.expanded.delete(agent.id):this.expanded.add(agent.id);this.followRequested=this.follows();this.schedule();};label.append(name,status,stats);head.append(label,track);list.append(canvas);detail.append(list);el.append(head,detail);this.lanes.append(el);
        v={el,name,status,stats,track,detail,list,canvas,bars:new Map(),rows:new Map(),items:[],entries:[],allocation:new StableLanes()};this.views.set(agent.id,v);list.tabIndex=0;list.setAttribute('aria-label',agent.name+' execution spans');list.onscroll=()=>{this.observeScroll(list);this.renderRows(v!);};
      }
      v.name.textContent=(this.expanded.has(agent.id)?'▾ ':'▸ ')+(agent.parentId?'↳ ':'')+agent.name;v.name.title=agent.task||agent.id;v.name.setAttribute('aria-expanded',String(this.expanded.has(agent.id)));
      const spans=all.filter(s=>s.agentId===agent.id).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));const turns=[...this.turns.values()].filter(t=>t.agentId===agent.id);
      v.stats.textContent=`${turns.length} turns · ${toolCount(spans)} tools · ${spans.filter(s=>s.status==='error').length} errors · Model requests ${modelCount(spans)||'—'}`;v.stats.title='Observed tools in retained history. Model requests counted from observed local runtime logs.';
      this.bars(v.track,v.bars,spans,v.allocation);
      v.detail.hidden=!this.expanded.has(agent.id);
      const items=this.visibleSpans(spans).sort(executionOrder),oldAnchor=v.entries[Math.floor(v.list.scrollTop/ROW_HEIGHT)]?.id,oldOffset=v.list.scrollTop%ROW_HEIGHT;
      const changed=items.length!==v.items.length||items.some((s,i)=>s.id!==v!.items[i]?.id);
      const positions=new Map<string,number>();if(changed&&!v.detail.hidden)for(const [id,row] of v.rows)positions.set(id,row.getBoundingClientRect().top);
      v.items=items;const groups=new Map<string,TraceSpan[]>();for(const item of items){const key=item.turnId||'unassigned';if(!groups.has(key))groups.set(key,[]);groups.get(key)!.push(item);}
      const entries:TraceRow[]=[];for(const [turnId,group] of [...groups].sort((a,b)=>Math.min(...a[1].map(s=>s.start))-Math.min(...b[1].map(s=>s.start)))){const contextId=agent.id+'/'+turnId;entries.push({id:'context/'+contextId,turnId,label:turnId==='unassigned'?'Unassigned context':'Turn '+turnId.slice(-8),count:group.length});if(!this.contexts.has(contextId))entries.push(...group.map(span=>({id:span.id,span})));}
      v.entries=entries;v.list.style.setProperty('--list-height',entries.length*ROW_HEIGHT+'px');
      if(!v.detail.hidden){
        if(this.follows())this.scrollTo(v.list,v.list.scrollHeight);
        else if(oldAnchor){const index=entries.findIndex(s=>s.id===oldAnchor);if(index>=0)this.scrollTo(v.list,index*ROW_HEIGHT+oldOffset);}
        if(this.focusRow){const index=entries.findIndex(e=>e.id===this.focusRow);if(index>=0){this.scrollTo(v.list,index*ROW_HEIGHT-ROW_HEIGHT);this.focusRow=null;}}
        this.renderRows(v,positions);
        if(changed&&this.follows())followPage=true;
      }
    }
    for(const [id,v] of this.views)if(!ids.has(id)){v.el.remove();this.views.delete(id);}
    this.note.textContent=`The minimap covers the full session; empty areas have no recorded spans${this.dropped?' and hatched history has no retained detail':''}. Completed operations sort by finish time; ongoing operations stay at the bottom, newest last. Live follows new work; scroll up or select a span to pause. Timing source, precision and inferred boundaries are shown in details. Output lifecycle markers do not measure provider compute. Point events have no execution duration. Up to 24 hours / 8,000 spans retained, with a bounded journal size.${this.dropped?' '+this.dropped+' older spans evicted.':''}`;
    this.renderInspector();this.tick();
    if(this.inspectRequested&&innerWidth<1200){
      // Explicit inspection owns this scroll. Applying the pre-render anchor
      // afterwards would immediately undo the navigation.
      this.inspectRequested=false;this.inspector.scrollIntoView({block:'start'});
      this.scrollPositions.set(this.panel,this.panel.scrollTop);
    }else if(this.follows()&&followPage){
      // Follow the last expanded trace, keeping the inspector out of the scroll
      // target. Each expanded agent independently follows its own open work.
      const target=[...this.views.values()].filter(v=>!v.detail.hidden).at(-1)?.list||this.lanes;
      const bottom=target.getBoundingClientRect().bottom-this.panel.getBoundingClientRect().top;
      const top=this.panel.scrollTop+bottom-this.panel.clientHeight+24;
      // New events may advance the page, but must not pull a reader back up
      // from below the list. Only an explicit Live/expand action may do that.
      this.scrollTo(this.panel,explicitFollow?top:Math.max(this.panel.scrollTop,top));
    }else if(anchor!==undefined&&anchorEl?.el.isConnected)this.scrollTo(this.panel,this.panel.scrollTop+anchorEl.el.getBoundingClientRect().top-anchor);
    this.inspectRequested=false;
  }
  private renderRows(v:AgentView,positions=new Map<string,number>()){
    const height=ROW_HEIGHT,first=Math.max(0,Math.floor(v.list.scrollTop/height)-3),last=Math.min(v.entries.length,first+18),keep=new Set<string>();
    v.list.style.setProperty('--list-height',v.entries.length*height+'px');
    for(let i=first;i<last;i++){const entry=v.entries[i];if(!entry.span){keep.add(entry.id);let row=v.rows.get(entry.id);if(!row){row=make('div','trace-context-row');const button=make('button');row.append(button);v.rows.set(entry.id,row);v.canvas.append(row);}row.style.top=i*height+'px';const key=(v.items[0]?.agentId||'')+'/'+entry.turnId,button=row.firstElementChild as HTMLButtonElement;button.textContent=(this.contexts.has(key)?'▸ ':'▾ ')+entry.label+` · ${entry.count} operations`;button.setAttribute('aria-expanded',String(!this.contexts.has(key)));button.onclick=()=>{this.pauseFollow();this.contexts.has(key)?this.contexts.delete(key):this.contexts.add(key);this.schedule();};continue;}const s=entry.span;keep.add(s.id);let row=v.rows.get(s.id);if(!row){row=make('div','trace-span-row');row.dataset.span=s.id;const label=make('button','trace-operation'),track=make('div','trace-track trace-operation-track'),bar=make('button','trace-bar'),time=make('span','trace-duration');label.onclick=bar.onclick=()=>this.selectSpan(s.id);track.append(bar);row.append(label,track,time);v.rows.set(s.id,row);v.canvas.append(row);}
      const moved=row.style.top!==i*height+'px';row.style.top=i*height+'px';
      if(positions.size&&!this.reducedMotion.matches&&moved){for(const animation of row.getAnimations())animation.cancel();const oldTop=positions.get(s.id),delta=oldTop===undefined?12:oldTop-row.getBoundingClientRect().top;
        if(Math.abs(delta)>1){row.animate([{transform:`translateY(${delta}px)`,opacity:oldTop===undefined?0:1},{transform:'translateY(0)',opacity:1}],{duration:240,easing:'cubic-bezier(.2,.7,.2,1)'});}
      }row.classList.toggle('selected',this.selected===s.id);
      const label=row.children[0] as HTMLButtonElement;label.textContent=this.label(s);label.title=`${stateLabels[executionState(s)]} · turn ${s.turnId||'unknown'} · ${s.label}`;const turns=[...this.turns.values()].filter(t=>t.agentId===s.agentId).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));const turn=turns.findIndex(t=>t.nativeId===s.turnId);label.dataset.category=(turn>=0?'Turn '+(turn+1)+' · ':'')+stateLabels[executionState(s)];
      const bar=row.querySelector<HTMLButtonElement>('.trace-bar')!;bar.className=`trace-bar state-${color[displayCategory(s)]} ${s.end===null?'ongoing':''} ${s.status==='error'?'trace-failed':''} ${s.timing==='unavailable'?'trace-untimed':''}`;this.position(bar,s);bar.setAttribute('aria-label',this.tooltipText(s));this.bindTooltip(bar,()=>this.tooltipText(this.spans.get(s.id)||s));
      row.querySelector('.trace-duration')!.textContent=spanDuration(s,this.now());
    }
    for(const [id,row] of v.rows)if(!keep.has(id)){row.remove();v.rows.delete(id);}
    // Match keyboard and reading order to the visual order without rebuilding rows.
    const focused=document.activeElement as HTMLElement|null;let next=v.canvas.firstElementChild;
    for(const id of keep){const row=v.rows.get(id)!;if(row!==next)v.canvas.insertBefore(row,next);else next=next.nextElementSibling;}
    if(focused?.isConnected&&v.canvas.contains(focused)&&document.activeElement!==focused)focused.focus({preventScroll:true});
  }
  private renderAccounting(){
    const s=this.selected&&this.spans.get(this.selected);if(!s||!this.accounting.isConnected)return;
    const turn=[...this.turns.values()].find(t=>t.agentId===s.agentId&&t.nativeId===s.turnId);
    if(!turn){this.accounting.textContent='Turn boundaries unavailable; wall-clock accounting cannot be established.';return;}
    const key=`${turn.id}/${this.revision}/${turn.end===null?Math.floor(this.now()/1000):turn.end}`;if(key===this.accountingKey)return;this.accountingKey=key;
    const result=accountTurn(turn,[...this.spans.values()],this.now());
    const title=make('h3','','Turn timing'),summary=make('p','',`${duration(result.wallMs)} wall clock · peak ${result.peakConcurrency} ${result.partial?'observed/inferred intervals':'observed operations'} · ${duration(result.overlapMs)} overlap · ${duration(result.unattributedMs)} unattributed`),table=make('table');
    const head=make('tr');for(const text of ['Activity','Cumulative','Coverage'])head.append(make('th','',text));table.append(head);
    for(const [label,bucket] of Object.entries(result.categories)){const row=make('tr');row.title=`Measured coverage: ${duration(bucket.measuredCoverageMs)}; inferred coverage: ${duration(bucket.inferredCoverageMs)}. Reported duration total: ${duration(bucket.reportedDurationMs)}.`;for(const text of [label,bucket.pointEvents===bucket.operations?'—':duration(bucket.cumulativeMs),bucket.pointEvents===bucket.operations?'—':duration(bucket.coverageMs)])row.append(make('td','',text));table.append(row);}
    this.accounting.replaceChildren(title,summary,table,make('p','inspector-estimate','Coverage is an interval union per category. Categories overlap and are not additive. Model requests include output lifecycles. Point events add no duration. '+(turn.resolutionMs===1000?'Turn boundaries have one-second precision. ':'')+(result.partial?'Includes inferred timing / partial observations. ':'')+(result.uncertainCorrelation?'Some causal correlations are unknown.':'')));
  }
  private renderInspector(){
    const s=this.selected?this.spans.get(this.selected):null;
    if(!s){const label=this.selected?'This span is no longer retained.':'Expand an agent to inspect its operations. Select a span to see timing, input, output and relationships.';if(this.inspectSignature!==label){this.inspectSignature=label;this.inspector.replaceChildren(make('p','',label));}return;}
    const signature=JSON.stringify([s,this.agents.get(s.agentId)?.name,s.relatedAgentIds.map(id=>this.agents.get(id)?.name)]);if(signature===this.inspectSignature)return;this.inspectSignature=signature;
    const sameSelection=this.inspector.dataset.span===s.id,scroll=this.inspector.scrollTop,opened=sameSelection?[...this.inspector.querySelectorAll('details')].map(d=>d.open):[];this.inspector.dataset.span=s.id;
    const agent=this.agents.get(s.agentId),top=make('div','inspector-heading'),chat=make('button','quiet-button','View conversation ↗');chat.onclick=()=>this.onChat(s.agentId);top.append(make('h2','',this.label(s)),chat);this.inspector.replaceChildren(top);
    const detail=make('div','inspector-state');detail.append(make('i','state-'+(s.status==='error'?'error':color[displayCategory(s)])),make('strong','',`${agent?.name||s.agentId} · ${stateLabels[executionState(s)]} · ${s.status}`),make('span','inspector-duration',spanDuration(s,this.now())));this.inspector.append(detail);
    const ev=evidence(s);
    this.inspector.append(make('p','inspector-time',isPoint(s)?`Event at ${new Date(s.start).toISOString()} · execution duration unavailable`:`${new Date(s.start).toISOString()} → ${s.end===null?'Open':new Date(s.end).toISOString()}`));
    this.inspector.append(make('p','inspector-estimate',`${ev.shape==='point'?'Point event':s.end===null?'Open span':ev.quality==='measured'?'Measured lifecycle interval':'Inferred interval'} · ${ev.source}. ${ev.startBoundary}${ev.endBoundary?' → '+ev.endBoundary:''}. Clock: ${ev.clock}; resolution ${duration(ev.resolutionMs)}. Identity correlation: ${ev.correlation}. ${ev.notes.join(' ')}`));
    if(s.durationMs!==undefined)this.inspector.append(make('p','inspector-estimate',`Runtime-reported operation duration: ${duration(s.durationMs)}. This may differ from the lifecycle interval or its placement precision.`));
    if(!s.parentSpanId)this.inspector.append(make('p','inspector-estimate','No parent operation is established. Overlapping siblings show temporal overlap; their causal relationship is unknown.'));
    this.inspector.append(this.accounting);this.accountingKey='';this.renderAccounting();
    const relations=make('div','trace-relations');const linked=[...(s.parentSpanId?[{id:s.parentSpanId,label:'Parent operation'}]:[]),...[...this.spans.values()].filter(x=>x.parentSpanId===s.id).map(x=>({id:x.id,label:'Child: '+x.label})),...[...this.spans.values()].filter(x=>x.id!==s.id&&s.metadata.modelRequestId&&x.metadata.modelRequestId===s.metadata.modelRequestId).slice(0,12).map(x=>({id:x.id,label:'Same request: '+x.label}))];for(const link of linked){const button=make('button','quiet-button',link.label);button.onclick=()=>this.reveal(link.id);relations.append(button);}
for(const id of s.relatedAgentIds){const button=make('button','quiet-button',(s.kind==='agentSpawn'?'Spawned ':s.kind==='agentWait'?'Waiting for ':'Related: ')+(this.agents.get(id)?.name||id.slice(-8)));button.onclick=()=>{this.pauseFollow();this.expanded.add(id);this.schedule();this.views.get(id)?.el.scrollIntoView({block:'nearest'});};relations.append(button);}if(agent?.parentId)relations.append(make('span','',`Parent agent: ${this.agents.get(agent.parentId)?.name||agent.parentId}`));this.inspector.append(relations);
    for(const [key,value] of Object.entries(s.metadata)){if(value===undefined||value===null||value===''||key==='toolCall')continue;const string=typeof value==='string'?value:JSON.stringify(value);const block=make('div','trace-field');block.append(make('span','eyebrow',key),make('pre','inspector-command',string.slice(0,500)));if(['command','input','output','error','modelRequestId'].includes(key)){const copy=make('button','quiet-button','Copy '+key);copy.onclick=async()=>{try{await navigator.clipboard.writeText(string);copy.textContent='Copied';}catch{copy.textContent='Select text to copy';}};block.append(copy);}if(string.length>500){const more=make('details'),summary=make('summary','','More detail (bounded preview)');more.append(summary,make('pre','inspector-command',string));block.append(more);}this.inspector.append(block);}
    const raw=make('details'),rawTitle=make('summary','','Raw trace event');raw.append(rawTitle,make('pre','inspector-command',JSON.stringify(s,null,2)));this.inspector.append(raw);
    const ids=make('details'),summary=make('summary','','Trace identifiers');ids.append(summary,make('pre','inspector-command',JSON.stringify({span:s.id,agent:s.agentId,turn:s.turnId,parentSpan:s.parentSpanId,kind:s.kind,startedAt:new Date(s.start).toISOString(),endedAt:s.end===null?null:new Date(s.end).toISOString(),nativeDurationMs:s.durationMs},null,2)));this.inspector.append(ids);
    const siblings=[...this.spans.values()].filter(x=>x.agentId===s.agentId&&x.start<s.start).sort((a,b)=>b.start-a.start);if(siblings[0]){const previous=make('button','quiet-button','← Previous: '+siblings[0].label);previous.onclick=()=>this.reveal(siblings[0].id);this.inspector.append(previous);}
    if(sameSelection){[...this.inspector.querySelectorAll('details')].forEach((d,i)=>d.open=opened[i]||false);this.inspector.scrollTop=scroll;}
  }
}
