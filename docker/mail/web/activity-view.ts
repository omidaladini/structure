import type {TraceAgent,TraceSpan,TraceTurn,TraceSnapshot,TraceDelta,Category} from '../src/web/execution-trace.js';
const make=<K extends keyof HTMLElementTagNameMap>(tag:K,cls='',text='')=>{const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;};
export const duration=(ms:number)=>{ms=Math.max(0,ms);return ms<1000?`${Math.round(ms)}ms`:ms<60000?`${(ms/1000).toFixed(ms<10000?1:0)}s`:ms<3600000?`${Math.floor(ms/60000)}m ${Math.floor(ms/1000)%60}s`:`${Math.floor(ms/3600000)}h ${Math.floor(ms/60000)%60}m`;};
const clock=(at:number)=>new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const labels:Record<Category,string>={llm:'Model',tool:'Tool / command',agent:'Agents',user:'User input',waiting:'Waiting',error:'Error',unknown:'Unknown'};
const color:Record<Category,string>={llm:'model',tool:'tool',agent:'agent',user:'input',waiting:'idle',error:'error',unknown:'unknown'};
const elapsed=(s:TraceSpan,now:number)=>s.durationMs??Math.max(0,(s.end??now)-s.start);
// Open operations sort after every completed operation; no predicted times.
const executionOrder=(a:TraceSpan,b:TraceSpan)=>(a.end??Infinity)-(b.end??Infinity)||a.start-b.start||a.id.localeCompare(b.id);
const ROW_HEIGHT=46;
const modelCount=(spans:TraceSpan[])=>spans.filter(s=>s.metadata.modelRequest).length;
const toolCount=(spans:TraceSpan[])=>new Set(spans.filter(s=>s.metadata.toolCall).map(s=>s.metadata.operationId||s.id)).size;
type AgentView={el:HTMLElement;name:HTMLButtonElement;status:HTMLElement;stats:HTMLElement;track:HTMLElement;bars:Map<string,HTMLButtonElement>;detail:HTMLElement;list:HTMLElement;canvas:HTMLElement;rows:Map<string,HTMLElement>;items:TraceSpan[]};
export class ActivityView {
  visible=false;
  private agents=new Map<string,TraceAgent>();private spans=new Map<string,TraceSpan>();private turns=new Map<string,TraceTurn>();
  private runId:string|null=null;private revision=-1;private dropped=0;private expanded=new Set<string>();private selected:string|null=null;
  private online=false;private offset=0;private frozen=Date.now();private end:number|null=null;private window=300000;private full=false;private scheduled=false;
  private panel=document.getElementById('activity-panel')!;
  private chart=make('div','trace-chart');private lanes=make('div','trace-agents');private views=new Map<string,AgentView>();
  private summary=make('p','trace-summary');private summaryTrack=make('div','trace-track trace-summary-track');private summaryBars=new Map<string,HTMLButtonElement>();
  private status=make('span','monitor-connection');private live=make('button','quiet-button','Live');private range=make('select');
  private axis=make('div','trace-axis');private inspector=make('section','activity-inspector');private note=make('p','monitor-note');private empty=make('p','monitor-empty','No execution spans recorded yet.');
  private inspectSignature='';private counter=0;private following=true;private followRequested=false;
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
    this.chart.append(this.axis,overview,this.lanes,this.empty);
    this.panel.append(heading,this.summary,toolbar,legend,this.chart,this.inspector,this.note);
    // Input pauses following before the browser scrolls. Scroll events also catch
    // scrollbar dragging; our own writes are recorded separately below.
    this.panel.addEventListener('wheel',event=>{if(!event.ctrlKey&&event.deltaY<0)this.pauseFollow();},{passive:true});
    this.panel.addEventListener('touchmove',()=>this.pauseFollow(),{passive:true});
    this.panel.addEventListener('keydown',event=>{if(['ArrowUp','PageUp','Home'].includes(event.key))this.pauseFollow();});
    this.panel.addEventListener('scroll',()=>this.observeScroll(this.panel),{passive:true});
    this.chart.addEventListener('wheel',event=>{if(!event.ctrlKey)return;event.preventDefault();const track=(event.target as HTMLElement).closest('.trace-track')||this.summaryTrack;const rect=track.getBoundingClientRect();this.zoom(event.deltaY>0?1.3:1/1.3,Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)));},{passive:false});
    setInterval(()=>{if(!this.visible||document.hidden)return;this.tick();if(++this.counter%5===0&&this.end===null)this.schedule();},1000);
  }
  replace(snapshot?:TraceSnapshot){if(!snapshot||snapshot.version!==2)return;if(this.runId!==snapshot.runId){this.expanded.clear();this.selected=null;this.end=null;this.following=true;this.followRequested=true;}
    this.runId=snapshot.runId;this.revision=snapshot.revision;this.offset=snapshot.at-Date.now();this.frozen=snapshot.at;this.dropped=snapshot.dropped;
    this.agents=new Map(snapshot.agents.map(a=>[a.id,a]));this.turns=new Map(snapshot.turns.map(t=>[t.id,t]));this.spans=new Map(snapshot.spans.map(s=>[s.id,s]));this.schedule();}
  update(delta:TraceDelta){if(delta.runId!==this.runId||delta.revision<=this.revision)return;this.revision=delta.revision;this.offset=delta.at-Date.now();this.frozen=delta.at;this.dropped=delta.dropped;
    for(const a of delta.agents)this.agents.set(a.id,a);for(const t of delta.turns)this.turns.set(t.id,t);for(const s of delta.spans)this.spans.set(s.id,s);for(const id of delta.removed)this.spans.delete(id);for(const id of delta.removedAgents||[])this.agents.delete(id);for(const id of delta.removedTurns||[])this.turns.delete(id);this.schedule();}
  setOnline(value:boolean){if(this.online&&!value)this.frozen=this.now();this.online=value;this.schedule();}
  now(){return this.online?Date.now()+this.offset:this.frozen;}
  show(){this.visible=true;this.panel.hidden=false;this.followRequested=this.follows();this.schedule();}
  hide(){this.visible=false;this.panel.hidden=true;}
  private follows(){return this.end===null&&this.following;}
  private pauseFollow(){if(!this.following)return;this.following=false;this.followRequested=false;this.tick();}
  private observeScroll(el:HTMLElement){const previous=this.scrollPositions.get(el);if(previous!==undefined&&el.scrollTop<previous-1)this.pauseFollow();this.scrollPositions.set(el,el.scrollTop);}
  private scrollTo(el:HTMLElement,top:number){el.scrollTop=top;this.scrollPositions.set(el,el.scrollTop);}
  private selectSpan(id:string){this.pauseFollow();this.selected=id;this.schedule();}
  private schedule(){if(!this.visible||this.scheduled)return;this.scheduled=true;requestAnimationFrame(()=>{this.scheduled=false;this.render();});}
  private bounds(){const now=this.now(),end=this.end??now;const first=Math.min(...[...this.spans.values()].map(s=>s.start),... [...this.turns.values()].map(t=>t.start),now);const width=this.full?Math.max(1000,end-first):this.window;return {start:end-width,end,width,now};}
  private pan(f:number){const b=this.bounds();this.full=false;this.window=b.width;this.range.value='';this.end=Math.min(this.now(),b.end+f*b.width);this.schedule();}
  private zoom(f:number,at:number){const b=this.bounds(),anchor=b.start+b.width*at;this.full=false;this.window=Math.max(1000,Math.min(86400000,b.width*f));this.end=Math.min(this.now(),anchor+this.window*(1-at));this.range.value=String(this.window);this.schedule();}
  private visibleSpans(spans:TraceSpan[]){const {start,end,now}=this.bounds();return spans.filter(s=>s.start<=end&&(s.end??now)>=start);}
  private tick(){
    const b=this.bounds();this.chart.style.setProperty('--trace-start',String(b.start));this.chart.style.setProperty('--trace-now',String(b.now));this.chart.style.setProperty('--trace-scale',(100/b.width).toFixed(12)+'%');
    this.status.textContent=!this.online?'Disconnected · paused':this.end===null?(this.following?'Live · following':'Live · scroll paused'):'History · '+clock(b.end);this.status.classList.toggle('online',this.online&&this.end===null);this.live.classList.toggle('active',this.follows());this.live.setAttribute('aria-pressed',String(this.follows()));
    [...this.axis.lastElementChild!.children].forEach((node,i)=>node.textContent=i===4&&this.end===null?'NOW':clock(b.start+b.width*i/4));
    const all=[...this.spans.values()],open=all.filter(s=>s.end===null),active=new Set(open.map(s=>s.agentId)),errors=all.filter(s=>s.status==='error').length;
    const turns=[...this.turns.values()],running=open.length>0||turns.some(t=>t.end===null&&t.status==='inProgress');const end=running?b.now:Math.max(...turns.map(t=>t.end||t.start),...all.map(s=>s.end||s.start),b.start);
    const start=Math.min(...turns.map(t=>t.start),...all.map(s=>s.start),end);
    this.summary.textContent=`${running?'Running':turns.length?'Completed / idle':'Ready'} · ${duration(end-start)} · ${this.agents.size} agent${this.agents.size===1?'':'s'} · ${active.size} active · ${toolCount(all)} observed tools · ${errors} errors · Model requests ${modelCount(all)||'—'} observed`;
    this.summary.title='Counts cover retained observations. Model request counts cover requests observed in local runtime logs.';
    for(const [id,v] of this.views){const current=open.filter(s=>s.agentId===id),latest=current.sort((a,b)=>a.start-b.start).at(-1);v.status.textContent=current.length?`${current.length>1?current.length+' concurrent · ':''}${this.label(latest!)} · ${duration(b.now-latest!.start)}`:this.agents.get(id)?.status||'Unknown';
      for(const [spanId,row] of v.rows){const s=this.spans.get(spanId);if(s?.end===null)row.querySelector('.trace-duration')!.textContent=duration(elapsed(s,b.now));}
    }
    const selected=this.selected&&this.spans.get(this.selected);const elapsedNode=this.inspector.querySelector('.inspector-duration');if(selected&&elapsedNode)elapsedNode.textContent=duration(elapsed(selected,b.now));
  }
  private bars(track:HTMLElement,map:Map<string,HTMLButtonElement>,items:TraceSpan[],summary=false){
    const spans=this.visibleSpans(items).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));
    // Allocate genuine overlap lanes. Collapsed density is compressed vertically;
    // expanded traces give every operation its own row without changing its time.
    const ends:number[]=[],lane=new Map<string,number>();
    for(const s of spans){let index=ends.findIndex(t=>t<=s.start);if(index<0)index=ends.length;ends[index]=s.end===s.start?s.start+1:s.end??Infinity;lane.set(s.id,index);}
    const keep=new Set(spans.map(s=>s.id));
    for(const s of spans){let bar=map.get(s.id);if(!bar){bar=make('button','trace-bar');bar.dataset.span=s.id;bar.onclick=event=>{event.stopPropagation();this.selectSpan(summary?s.id.slice('overview/'.length):s.id);};map.set(s.id,bar);track.append(bar);}
      bar.className=`trace-bar state-${color[s.category]} ${s.end===null?'ongoing':''} ${s.status==='error'?'trace-failed':''} ${s.timing==='unavailable'?'trace-untimed':''}`;
      const height=(summary?34:58)/Math.max(1,ends.length);bar.style.top=(lane.get(s.id)!*height+3)+'px';bar.style.height=Math.max(2,height-2)+'px';this.position(bar,s);
      bar.title=`${this.label(s)} · ${duration(elapsed(s,this.now()))} · ${s.timing} timing`;bar.setAttribute('aria-label',bar.title);bar.setAttribute('aria-pressed',String(this.selected===s.id));bar.textContent=height>=13?this.label(s):'';
    }
    for(const [id,bar] of map)if(!keep.has(id)){bar.remove();map.delete(id);}
  }
  private label(s:TraceSpan){const names=s.relatedAgentIds.map(id=>this.agents.get(id)?.name||id.slice(-6));return names.length&&['agentSpawn','agentWait','agentMessageSend'].includes(s.kind)?({agentSpawn:'Spawn ',agentWait:'Wait for ',agentMessageSend:'Message '} as Record<string,string>)[s.kind]+names.join(', '):s.label;}
  private position(bar:HTMLElement,s:TraceSpan){bar.style.left=`calc((${s.start} - var(--trace-start)) * var(--trace-scale))`;bar.style.width=s.end===null?`max(5px, calc((var(--trace-now) - ${s.start}) * var(--trace-scale)))`:`max(5px, calc(${Math.max(0,s.end-s.start)} * var(--trace-scale)))`;}
  private render(){if(!this.visible)return;
    let followPage=this.followRequested;this.followRequested=false;
    const anchorEl=[...this.views.values()].find(v=>v.el.getBoundingClientRect().bottom>this.panel.getBoundingClientRect().top);const anchor=anchorEl?.el.getBoundingClientRect().top;
    const all=[...this.spans.values()];this.empty.hidden=!!all.length;
    // The overview uses merged category intervals; per-agent and expanded rows
    // retain individual span identity and overlap without thousands of summary nodes.
    const merged:TraceSpan[]=[];for(const category of Object.keys(labels) as Category[]){let last:TraceSpan|undefined;for(const s of this.visibleSpans(all.filter(s=>s.category===category)).sort((a,b)=>a.start-b.start)){if(last&&(last.end??Infinity)>=s.start){last.end=last.end===null||s.end===null?null:Math.max(last.end,s.end);continue;}last={...s,id:'overview/'+s.id,label:labels[category]};merged.push(last);}}
    this.bars(this.summaryTrack,this.summaryBars,merged,true);
    const ids=new Set<string>();
    for(const agent of [...this.agents.values()].sort((a,b)=>Number(!!a.parentId)-Number(!!b.parentId)||a.start-b.start||a.id.localeCompare(b.id))){
      ids.add(agent.id);let v=this.views.get(agent.id);
      if(!v){const el=make('section','trace-agent'),head=make('div','trace-agent-head'),label=make('div','trace-agent-label'),name=make('button','timeline-name'),status=make('span','timeline-status'),stats=make('span','trace-counts'),track=make('div','trace-track'),detail=make('div','trace-expanded'),list=make('div','trace-virtual'),canvas=make('div','trace-rows');
        name.onclick=()=>{this.expanded.has(agent.id)?this.expanded.delete(agent.id):this.expanded.add(agent.id);this.followRequested=this.follows();this.schedule();};label.append(name,status,stats);head.append(label,track);list.append(canvas);detail.append(list);el.append(head,detail);this.lanes.append(el);
        v={el,name,status,stats,track,detail,list,canvas,bars:new Map(),rows:new Map(),items:[]};this.views.set(agent.id,v);list.tabIndex=0;list.setAttribute('aria-label',agent.name+' execution spans');list.onscroll=()=>{this.observeScroll(list);this.renderRows(v!);};
      }
      v.name.textContent=(this.expanded.has(agent.id)?'▾ ':'▸ ')+(agent.parentId?'↳ ':'')+agent.name;v.name.title=agent.task||agent.id;v.name.setAttribute('aria-expanded',String(this.expanded.has(agent.id)));
      const spans=all.filter(s=>s.agentId===agent.id).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));const turns=[...this.turns.values()].filter(t=>t.agentId===agent.id);
      v.stats.textContent=`${turns.length} turns · ${toolCount(spans)} tools · ${spans.filter(s=>s.status==='error').length} errors · Model requests ${modelCount(spans)||'—'}`;v.stats.title='Observed tools in retained history. Model requests counted from observed local runtime logs.';
      v.el.classList.toggle('has-error',spans.some(s=>s.status==='error'));this.bars(v.track,v.bars,spans);
      v.detail.hidden=!this.expanded.has(agent.id);
      const items=this.visibleSpans(spans).sort(executionOrder),oldAnchor=v.items[Math.floor(v.list.scrollTop/ROW_HEIGHT)]?.id,oldOffset=v.list.scrollTop%ROW_HEIGHT;
      const changed=items.length!==v.items.length||items.some((s,i)=>s.id!==v!.items[i]?.id);
      const positions=new Map<string,number>();if(changed&&!v.detail.hidden)for(const [id,row] of v.rows)positions.set(id,row.getBoundingClientRect().top);
      v.items=items;v.list.style.setProperty('--list-height',items.length*ROW_HEIGHT+'px');
      if(!v.detail.hidden){
        if(this.follows())this.scrollTo(v.list,v.list.scrollHeight);
        else if(oldAnchor){const index=items.findIndex(s=>s.id===oldAnchor);if(index>=0)this.scrollTo(v.list,index*ROW_HEIGHT+oldOffset);}
        this.renderRows(v,positions);
        if(changed&&this.follows())followPage=true;
      }
    }
    for(const [id,v] of this.views)if(!ids.has(id)){v.el.remove();this.views.delete(id);}
    this.note.textContent=`Completed operations sort by finish time; ongoing operations stay at the bottom, newest last. Live follows new work; scroll up or select a span to pause. Native timestamps are exact when supplied. Sampled/unknown placement is marked in span details. Model waits and generation use local runtime telemetry where available. Up to 24 hours / 8,000 spans retained, with a bounded journal size.${this.dropped?' '+this.dropped+' older spans evicted.':''}`;
    this.renderInspector();this.tick();
    if(this.follows()&&followPage){
      // Follow the last expanded trace, keeping the inspector out of the scroll
      // target. Each expanded agent independently follows its own open work.
      const target=[...this.views.values()].filter(v=>!v.detail.hidden).at(-1)?.list||this.lanes;
      const bottom=target.getBoundingClientRect().bottom-this.panel.getBoundingClientRect().top;
      this.scrollTo(this.panel,this.panel.scrollTop+bottom-this.panel.clientHeight+24);
    }else if(anchor!==undefined&&anchorEl?.el.isConnected)this.scrollTo(this.panel,this.panel.scrollTop+anchorEl.el.getBoundingClientRect().top-anchor);
  }
  private renderRows(v:AgentView,positions=new Map<string,number>()){
    const height=ROW_HEIGHT,first=Math.max(0,Math.floor(v.list.scrollTop/height)-3),last=Math.min(v.items.length,first+18),keep=new Set<string>();
    v.list.style.setProperty('--list-height',v.items.length*height+'px');
    for(let i=first;i<last;i++){const s=v.items[i];keep.add(s.id);let row=v.rows.get(s.id);if(!row){row=make('div','trace-span-row');row.dataset.span=s.id;const label=make('button','trace-operation'),track=make('div','trace-track trace-operation-track'),bar=make('button','trace-bar'),time=make('span','trace-duration');label.onclick=bar.onclick=()=>this.selectSpan(s.id);track.append(bar);row.append(label,track,time);v.rows.set(s.id,row);v.canvas.append(row);}
      const moved=row.style.top!==i*height+'px';row.style.top=i*height+'px';
      if(positions.size&&!this.reducedMotion.matches&&moved){for(const animation of row.getAnimations())animation.cancel();const oldTop=positions.get(s.id),delta=oldTop===undefined?12:oldTop-row.getBoundingClientRect().top;
        if(Math.abs(delta)>1){row.animate([{transform:`translateY(${delta}px)`,opacity:oldTop===undefined?0:1},{transform:'translateY(0)',opacity:1}],{duration:240,easing:'cubic-bezier(.2,.7,.2,1)'});}
      }row.classList.toggle('selected',this.selected===s.id);
      const label=row.children[0] as HTMLButtonElement;label.textContent=this.label(s);label.title=`${labels[s.category]} · turn ${s.turnId||'unknown'} · ${s.label}`;const turns=[...this.turns.values()].filter(t=>t.agentId===s.agentId).sort((a,b)=>a.start-b.start||a.id.localeCompare(b.id));const turn=turns.findIndex(t=>t.nativeId===s.turnId);label.dataset.category=(turn>=0?'Turn '+(turn+1)+' · ':'')+labels[s.category];
      const bar=row.querySelector<HTMLButtonElement>('.trace-bar')!;bar.className=`trace-bar state-${color[s.category]} ${s.end===null?'ongoing':''} ${s.status==='error'?'trace-failed':''} ${s.timing==='unavailable'?'trace-untimed':''}`;this.position(bar,s);bar.title=`${this.label(s)} · ${duration(elapsed(s,this.now()))}`;bar.setAttribute('aria-label',bar.title);
      row.querySelector('.trace-duration')!.textContent=duration(elapsed(s,this.now()));
    }
    for(const [id,row] of v.rows)if(!keep.has(id)){row.remove();v.rows.delete(id);}
    // Match keyboard and reading order to the visual order without rebuilding rows.
    const focused=document.activeElement as HTMLElement|null;let next=v.canvas.firstElementChild;
    for(const id of keep){const row=v.rows.get(id)!;if(row!==next)v.canvas.insertBefore(row,next);else next=next.nextElementSibling;}
    if(focused?.isConnected&&v.canvas.contains(focused)&&document.activeElement!==focused)focused.focus({preventScroll:true});
  }
  private renderInspector(){
    const s=this.selected?this.spans.get(this.selected):null;
    if(!s){const label=this.selected?'This span is no longer retained.':'Expand an agent to inspect its operations. Select a span to see timing, input, output and relationships.';if(this.inspectSignature!==label){this.inspectSignature=label;this.inspector.replaceChildren(make('p','',label));}return;}
    const signature=JSON.stringify([s,this.agents.get(s.agentId)?.name,s.relatedAgentIds.map(id=>this.agents.get(id)?.name)]);if(signature===this.inspectSignature)return;this.inspectSignature=signature;
    const agent=this.agents.get(s.agentId),top=make('div','inspector-heading'),chat=make('button','quiet-button','View conversation ↗');chat.onclick=()=>this.onChat(s.agentId);top.append(make('h2','',this.label(s)),chat);this.inspector.replaceChildren(top);
    const detail=make('div','inspector-state');detail.append(make('i','state-'+color[s.category]),make('strong','',`${agent?.name||s.agentId} · ${labels[s.category]} · ${s.status}`),make('span','inspector-duration',duration(elapsed(s,this.now()))));this.inspector.append(detail);
    this.inspector.append(make('p','inspector-time',`${clock(s.start)} → ${s.end===null?'Now':clock(s.end)} · ${s.timing} start / ${s.endTiming||s.timing} end`));
    if(s.timing!=='native'||s.endTiming&&s.endTiming!=='native')this.inspector.append(make('p','inspector-estimate',s.timing==='unavailable'?'Execution position is unavailable. This marker shows when Structure first saw the completed item.':s.timing==='sampled'?'Observed on refresh; boundaries may lag.':s.timing==='legacy'?'Legacy state interval, recorded before individual spans were available.':'Timing includes observations made by Structure; it is not a measured model request.'));
    const relations=make('div','trace-relations');for(const id of s.relatedAgentIds){const button=make('button','quiet-button',(s.kind==='agentSpawn'?'Spawned ':s.kind==='agentWait'?'Waiting for ':'Related: ')+(this.agents.get(id)?.name||id.slice(-8)));button.onclick=()=>{this.pauseFollow();this.expanded.add(id);this.schedule();this.views.get(id)?.el.scrollIntoView({block:'nearest'});};relations.append(button);}if(agent?.parentId)relations.append(make('span','',`Parent agent: ${this.agents.get(agent.parentId)?.name||agent.parentId}`));this.inspector.append(relations);
    for(const [key,value] of Object.entries(s.metadata)){if(value===undefined||value===null||value===''||key==='toolCall')continue;const string=typeof value==='string'?value:JSON.stringify(value);const block=make('div','trace-field');block.append(make('span','eyebrow',key),make('pre','inspector-command',string.slice(0,500)));if(string.length>500){const more=make('details'),summary=make('summary','','More detail (bounded preview)');more.append(summary,make('pre','inspector-command',string));block.append(more);}this.inspector.append(block);}
    const ids=make('details'),summary=make('summary','','Trace identifiers');ids.append(summary,make('pre','inspector-command',JSON.stringify({span:s.id,agent:s.agentId,turn:s.turnId,parentSpan:s.parentSpanId,kind:s.kind,startedAt:new Date(s.start).toISOString(),endedAt:s.end===null?null:new Date(s.end).toISOString(),nativeDurationMs:s.durationMs},null,2)));this.inspector.append(ids);
    const siblings=[...this.spans.values()].filter(x=>x.agentId===s.agentId&&x.start<s.start).sort((a,b)=>b.start-a.start);if(siblings[0]){const previous=make('button','quiet-button','← Previous: '+siblings[0].label);previous.onclick=()=>{this.selected=siblings[0].id;this.schedule();};this.inspector.append(previous);}
  }
}
