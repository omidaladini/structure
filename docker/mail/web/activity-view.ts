import type { ActivityRow, ActivitySnapshot, ActivitySpan, ActivityKind } from '../src/web/activity.js';
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;};
export const duration = (ms: number) => { const s=Math.max(0,Math.floor(ms/1000));return s<60?`${s}s`:s<3600?`${Math.floor(s/60)}m ${s%60}s`:`${Math.floor(s/3600)}h ${Math.floor(s%3600/60)}m`; };
const clock = (at: number) => new Date(at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});
const labels: Record<ActivityKind,string> = {model:'Model',tool:'Tool / command',agent:'Other agents',input:'Your input',idle:'Idle / done',error:'Error',unknown:'Unavailable'};

// Presentation only. Replace this renderer without changing recording or transport.
export class ActivityView {
  rows = new Map<string, ActivityRow>();
  visible = false;
  private online = false;
  private offset = 0;
  private frozen = Date.now();
  private end: number | null = null;
  private window = 300_000;
  private selected: {id:string;at:number|null;spanId?:string} | null = null;
  private laneViews = new Map<string,{el:HTMLElement;name:HTMLButtonElement;status:HTMLElement;track:HTMLElement;bars:Map<string,HTMLButtonElement>}>();
  private panel = document.getElementById('activity-panel')!;
  private lanes = make('div','timeline-lanes');
  private inspector = make('section','activity-inspector');
  private axis = make('div','timeline-axis');
  private status = make('span','monitor-connection');
  private live = make('button','quiet-button','Live');
  private range = make('select');
  private empty = make('p','monitor-empty','Activity will appear here when Codex connects.');
  constructor(private onChat:(id:string)=>void) {
    const heading=make('div','monitor-heading');
    const title=make('div');title.append(make('p','eyebrow','YOUR AGENTS, OVER TIME'),make('h1','','Activity'));
    const back=make('button','quiet-button','Back to chat ↗');back.onclick=()=>onChat('');
    heading.append(title,back);
    const toolbar=make('div','monitor-toolbar');
    this.range.setAttribute('aria-label','Timeline time window');
    for(const [value,label] of [[60000,'1 minute'],[300000,'5 minutes'],[900000,'15 minutes'],[3600000,'1 hour'],[86400000,'24 hours']] as const){const option=make('option','',label);option.value=String(value);this.range.append(option);}
    this.range.value=String(this.window);this.range.onchange=()=>{this.window=+this.range.value;this.render();};
    const previous=make('button','icon-button','‹');previous.setAttribute('aria-label','Earlier activity');previous.onclick=()=>{this.end=(this.end??this.now())-this.window/2;this.render();};
    const next=make('button','icon-button','›');next.setAttribute('aria-label','Later activity');next.onclick=()=>{const end=(this.end??this.now())+this.window/2;this.end=end>=this.now()?null:end;this.render();};
    this.live.onclick=()=>{this.end=null;this.selected=null;this.render();};
    toolbar.append(this.status,previous,next,this.range,this.live);
    const legend=make('div','activity-legend');
    for(const [kind,label] of Object.entries(labels)){const item=make('span','legend-item');item.append(make('i','state-'+kind),document.createTextNode(label));legend.append(item);}
    const chart=make('div','timeline-chart');chart.append(this.axis,this.lanes,this.empty);
    this.panel.append(heading,toolbar,legend,chart,this.inspector,make('p','monitor-note','Recent activity is kept for up to 24 hours. Blank time has no recorded observation. Tool and remote work share the blue color.'));
    setInterval(()=>{if(!document.hidden)this.render();},1000);
  }
  replace(snapshot?: ActivitySnapshot) { if(!snapshot)return;this.offset=snapshot.at-Date.now();this.rows=new Map(snapshot.rows.map(r=>[r.id,r]));this.render(); }
  update(at:number,row:ActivityRow) {this.offset=at-Date.now();this.rows.set(row.id,row);this.render();}
  setOnline(value:boolean) {if(this.online&&!value)this.frozen=this.now();this.online=value;this.render();}
  now() {return this.online?Date.now()+this.offset:this.frozen;}
  selectAgent(id:string) {this.inspect(id,this.end);}
  private inspect(id:string,at:number|null,spanId?:string) {this.selected={id,at,spanId};this.render();this.inspector.scrollIntoView({block:'nearest'});}
  show() {this.visible=true;this.panel.hidden=false;this.render();}
  hide() {this.visible=false;this.panel.hidden=true;}
  current(id:string) {return this.rows.get(id)?.spans.at(-1);}
  private render() {
    if(!this.visible)return;
    const now=this.now(),end=this.end??now,start=end-this.window;
    this.status.textContent=!this.online?'Disconnected · paused':this.end===null?'Live activity':'History · '+clock(end);
    this.status.classList.toggle('online',this.online&&this.end===null);
    this.live.classList.toggle('active',this.end===null);this.live.disabled=!this.online;
    this.axis.replaceChildren(make('span','','AGENT'),make('div','axis-times'));
    const ticks=this.axis.lastElementChild!;
    for(let i=0;i<=4;i++)ticks.append(make('span','',i===4&&this.end===null?'NOW':clock(start+i*this.window/4)));
    const keep=new Set<string>();
    const rows=[...this.rows.values()].sort((a,b)=>Number(!!a.parentId)-Number(!!b.parentId)||a.spans[0]?.start-b.spans[0]?.start);
    this.empty.hidden=!!rows.length;
    for(const row of rows){
      keep.add(row.id);let view=this.laneViews.get(row.id);
      if(!view){
        const el=make('div','timeline-row'),label=make('div','timeline-label'),name=make('button','timeline-name',row.name),status=make('span','timeline-status'),track=make('div','timeline-track');
        name.onclick=()=>this.inspect(row.id,this.end);
        track.onclick=event=>{if(event.target!==track)return;const box=track.getBoundingClientRect();const at=(this.end??this.now())-this.window+Math.max(0,Math.min(1,(event.clientX-box.left)/box.width))*this.window;this.end=this.end??this.now();this.inspect(row.id,at);};
        label.append(name,status);el.append(label,track);this.lanes.append(el);view={el,name,status,track,bars:new Map()};this.laneViews.set(row.id,view);
      }
      const inspectedAt=this.selected?.at??this.end;
      const latest=inspectedAt===null?row.spans.at(-1):row.spans.find(s=>s.start<=inspectedAt&&(s.end===null?inspectedAt<=now:inspectedAt<s.end));view.name.textContent=(row.parentId?'↳ ':'')+row.name;
      view.name.title=row.task||row.name;
      view.el.classList.toggle('selected',this.selected?.id===row.id);
      view.status.textContent=latest?latest.label+' · '+duration((inspectedAt??latest.end??now)-latest.start):'No observation';
      view.status.dataset.kind=latest?.kind||'unknown';
      const visible=new Set<string>();
      for(const span of row.spans){
        const right=Math.min(end,span.end??now),left=Math.max(start,span.start);
        if(right<start||left>end||right<left)continue;
        visible.add(span.id);let bar=view.bars.get(span.id);
        if(!bar){bar=make('button','timeline-span');bar.onclick=event=>{event.stopPropagation();this.end=this.end??this.now();this.inspect(row.id,span.start,span.id);};view.bars.set(span.id,bar);view.track.append(bar);}
        bar.className='timeline-span state-'+span.kind+(span.end===null?' ongoing':'');
        bar.style.left=((left-start)/this.window*100)+'%';bar.style.width=Math.max(.3,(right-left)/this.window*100)+'%';
        const description=`${row.name}: ${span.label}, ${duration((span.end??now)-span.start)}. ${span.details.join('. ')}`;
        bar.title=description;bar.setAttribute('aria-label',description);bar.textContent=(right-left)/this.window>.14?span.label:'';
      }
      for(const [id,bar] of view.bars)if(!visible.has(id)){bar.remove();view.bars.delete(id);}
      let cursor=view.track.querySelector<HTMLElement>('.timeline-cursor');
      if(this.selected?.at!=null&&this.selected.at>=start&&this.selected.at<=end){if(!cursor){cursor=make('i','timeline-cursor');view.track.append(cursor);}cursor.style.left=((this.selected.at-start)/this.window*100)+'%';}else cursor?.remove();
    }
    for(const [id,view] of this.laneViews)if(!keep.has(id)){view.el.remove();this.laneViews.delete(id);}
    this.renderInspector(now);
  }
  private renderInspector(now:number){
    const row=this.selected?this.rows.get(this.selected.id):undefined;
    if(!row){this.inspector.dataset.signature='';this.inspector.replaceChildren(make('p','','Select an agent for its current activity, or tap a colored interval to look back in time.'));return;}
    const at=this.selected!.at??now;
    const span=this.selected!.at===null?row.spans.at(-1):this.selected!.spanId?row.spans.find(s=>s.id===this.selected!.spanId):row.spans.find(s=>s.start<=at&&(s.end===null?at<=now:at<s.end));
    const signature=JSON.stringify([row.id,this.selected!.at,this.selected!.spanId,span?.id,span?.end,span?.details]);
    if(this.inspector.dataset.signature!==signature){
      this.inspector.dataset.signature=signature;
      const top=make('div','inspector-heading');top.append(make('h2','',row.name));
      const chat=make('button','quiet-button','View conversation ↗');chat.onclick=()=>this.onChat(row.id);top.append(chat);
      this.inspector.replaceChildren(top);
      if(row.task)this.inspector.append(make('p','inspector-task',row.task));
      const state=make('div','inspector-state');state.append(make('i','state-'+(span?.kind||'unknown')),make('strong','',span?.label||'No observation at this time'),make('span','inspector-duration'));
      this.inspector.append(state,make('p','inspector-time'));
      for(const detail of span?.details||[])this.inspector.append(make('pre','inspector-command',detail));
      if(span?.sampled)this.inspector.append(make('p','inspector-estimate','Observed on refresh; this boundary may lag the actual change.'));
    }
    const elapsed=this.inspector.querySelector('.inspector-duration');if(elapsed)elapsed.textContent=span?duration((span.end??now)-span.start):'';
    const time=this.inspector.querySelector('.inspector-time');if(time)time.textContent=span?`${clock(span.start)} → ${span.end===null?'now':clock(span.end)}${this.selected!.at!==null?' · inspected at '+clock(at):''}`:clock(at);
  }
}
