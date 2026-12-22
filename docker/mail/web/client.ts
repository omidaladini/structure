import {chatEntries,reasoningText,activityFailed} from './chat-activity.js';
import {ImageComposer,renderImages,imageIds} from './images.js';
import { ActivityView } from './activity-view.js';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { applyEvent, activeTurn, agentActivity, type Thread, type Turn, type Item } from '../src/web/state.js';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const scroller = $('scroll'), messages = $('messages'), input = $<HTMLTextAreaElement>('message');
let threads = new Map<string, Thread>();
let mainId: string | null = null, selected: string | null = null;
let cursors: Record<string, string | null> = {};
let requests = new Map<string, any>();
let imageSupport = false;
let online = false, following = true, scheduled = false, sending = false;
let stream: EventSource | undefined;
let activityStream: EventSource | undefined;
let paginatedHistory=false;
const historyLoaded=new Set<string>(),historyLoading=new Set<string>();
const expandedItems=new Map<string,Item>();
const expandedActivity=new Map<string,{items:Item[];cursor:string|null;loading:boolean;revision?:string}>();
let authCheck = false;
const monitor = new ActivityView(id => id ? navigate(id,false) : backToChat());
const positions=new Map<string,number>();
let initialized=false;
function navigate(id:string|null, timeline:boolean, replace=false) {
  selected=id===mainId?null:id;
  const state={codex:true,selected,timeline};
  if(replace||!$('drawer').inert||monitor.visible)history.replaceState(state,'');
  else history.pushState(state,'');
  showMonitor(timeline);
  render();
  if(!timeline)void refreshAgent();
}
function backToChat(){
  if(history.state?.timeline)history.back();
  else navigate(selected,false,true);
}
window.addEventListener('popstate',event=>{
  const state=event.state;
  if(state?.drawer){openDrawer();return;}
  selected=state?.selected&&threads.has(state.selected)?state.selected:null;
  showMonitor(!!state?.timeline);
  render();
  if(selected)void refreshAgent();
});
function showMonitor(open:boolean) {
  $('timeline').hidden=open;
  if(open)input.blur();
  open?monitor.show():monitor.hide();
  activityStream?.close();activityStream=undefined;
  if(open&&paginatedHistory){
    activityStream=new EventSource('/codex/api/events?activity=1');
    activityStream.addEventListener('traceSnapshot',event=>monitor.replace(JSON.parse((event as MessageEvent).data)));
    activityStream.addEventListener('trace',event=>monitor.update(JSON.parse((event as MessageEvent).data)));
  }
  scroller.hidden=open;
  document.querySelector<HTMLElement>('.composer-area')!.hidden=open;
  if(open)$('jump').hidden=true;
  closeDrawer();
}
$('timeline').onclick=$('open-activity').onclick=()=>navigate(selected,true);
let pending: any;
try { pending = JSON.parse(sessionStorage.getItem('structure-codex-pending') || 'null'); input.value = sessionStorage.getItem('structure-codex-draft') || ''; } catch {}
const imageComposer=new ImageComposer(api,schedule,text=>notice(text));
function notice(text = '') { $('notice').textContent = text; $('notice').hidden = !text; }
function savePending(value: any) { pending = value; try { value ? sessionStorage.setItem('structure-codex-pending', JSON.stringify(value)) : sessionStorage.removeItem('structure-codex-pending'); } catch {} }
async function api(path: string, data?: any) {
  const response = await fetch('/codex/api/' + path, { method: data === undefined ? 'GET' : 'POST', headers: data === undefined ? {} : { 'content-type': 'application/json', 'x-structure-request': '1' }, body: data === undefined ? undefined : JSON.stringify(data) });
  if (response.status === 401 && path !== 'login') { showLogin(); throw new Error('Sign in to connect to your workspace'); }
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Connection unavailable');
  return value;
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const el = document.createElement(tag); el.className = className; el.textContent = text; return el;
}
const threadView = () => threads.get(selected || mainId || '');
const agentName = (t?: Thread) => t?.id === mainId ? 'Codex' : t?.agentNickname || t?.name || (t ? 'Agent ' + t.id.slice(-6) : 'Agent');
const agentStatus = (t: Thread) => agentActivity(t, threads).status;
function mergeThread(t: Thread) {
  const old=threads.get(t.id);
  if(t.partial&&old){
    const turns=[...old.turns];
    for(const incoming of t.turns){
      const index=turns.findIndex(turn=>turn.id===incoming.id);
      if(index<0){turns.push(incoming);continue;}
      const previous=turns[index],first=previous.items.findIndex(item=>item.id===incoming.items[0]?.id);
      const items=first>=0?[...previous.items.slice(0,first),...incoming.items]:[...previous.items.filter(item=>!incoming.items.some(next=>next.id===item.id)),...incoming.items];
      turns[index]={...incoming,items};
    }
    t={...t,turns};
  }else if(old?.turns.length&&t.turns.length){
    const first=old.turns.findIndex(turn=>turn.id===t.turns[0].id);
    if(first>0)t.turns=[...old.turns.slice(0,first),...t.turns];
  }
  threads.set(t.id,t);
  if(t.historyCursor!==undefined&&!historyLoaded.has(t.id))cursors[t.id]=t.historyCursor;
}
let agentLoading = false;
async function refreshAgent() {
  const id = selected;
  if (!online || !id || id === mainId || agentLoading) return;
  agentLoading = true;
  try { mergeThread(await api('agent',{threadId:id})); schedule(); }
  catch(e) { if (id === selected) notice(String(e)); }
  finally { agentLoading = false; }
}
setInterval(() => { if (!document.hidden) void refreshAgent(); }, 10_000);
function markdown(el: HTMLElement, text: string) {
  if (el.dataset.source === text) return;
  el.dataset.source = text;
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }) as string, {
    ALLOWED_TAGS: ['p','br','strong','em','del','a','ul','ol','li','h1','h2','h3','h4','blockquote','pre','code','hr','table','thead','tbody','tr','th','td'],
    ALLOWED_ATTR: ['href','title','class','start'],
  });
  el.querySelectorAll('a').forEach(a => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
  el.querySelectorAll('table').forEach(table => { const wrapper = element('div','table-wrap'); table.replaceWith(wrapper); wrapper.append(table); });
  el.querySelectorAll('pre').forEach(pre => {
    const button = element('button','copy-code','Copy'); button.type = 'button';
    button.onclick = async () => { try { await navigator.clipboard.writeText(pre.querySelector('code')?.textContent || ''); button.textContent = 'Copied'; setTimeout(() => button.textContent = 'Copy', 1500); } catch { notice('Select the code to copy it.'); } };
    const language = pre.querySelector('code')?.className.match(/language-([\w+-]+)/)?.[1];
    if (language) pre.prepend(element('span','code-language',language));
    pre.prepend(button);
  });
}
const itemViews = new Map<string, HTMLElement>();
const turnViews = new Map<string, HTMLElement>();
const stripViews = new Map<string, HTMLDetailsElement>();
function activity(item: Item) {
  const labels: Record<string,string> = { reasoning:'Thoughts', commandExecution:'Ran a command', fileChange:'Updated files', mcpToolCall:'Used a tool', dynamicToolCall:'Used a tool', collabAgentToolCall:'Coordinated with an agent', subAgentActivity:'Agent activity', webSearch:'Searched the web', contextCompaction:'Conversation condensed', imageView:'Viewed an image', imageGeneration:'Generated an image', sleep:'Waiting', hookPrompt:'Workspace context' };
  if(item.type==='historyActivity')return {label:item.label||'Activity',detail:''};
  let label = labels[item.type] || item.type.replace(/[A-Z]/g, s => ' ' + s.toLowerCase());
  if (item.type === 'mcpToolCall') label = `${item.server} · ${item.tool}`;
  if (item.type === 'commandExecution') label = item.command?.split('\n')[0]?.slice(0, 100) || label;
  let detail = '';
  if (item.type === 'commandExecution') detail = [item.command,item.aggregatedOutput].filter(Boolean).join('\n\n');
  else if (item.type === 'reasoning') detail = reasoningText(item);
  else if (item.type === 'mcpToolCall') {
    const result = item.result?.content?.map((part: any) => part.type === 'text' ? part.text : `[${part.type}]`).join('\n') || '';
    detail = [item.arguments && Object.keys(item.arguments).length ? 'Input\n' + JSON.stringify(item.arguments,null,2) : '', result, item.error?.message].filter(Boolean).join('\n\n');
  }
  else if (item.type === 'collabAgentToolCall') {
    label = ({spawnAgent:'Started an agent',wait:'Waiting for agents',sendInput:'Messaged an agent',closeAgent:'Closed an agent',resumeAgent:'Resumed an agent'} as Record<string,string>)[item.tool] || 'Agent coordination';
    detail = [item.prompt,...Object.entries(item.agentsStates || {}).map(([id,state]:[string,any]) => `${agentName(threads.get(id))}: ${state.status}${state.message ? '\n' + state.message : ''}`)].filter(Boolean).join('\n\n');
  }
  else if (item.type === 'subAgentActivity') { label = `${agentName(threads.get(item.agentThreadId))} · ${item.kind}`; detail = item.agentPath || ''; }
  else if (item.type === 'dynamicToolCall') { label=item.tool||label;detail=[item.arguments?JSON.stringify(item.arguments,null,2):'',...(item.contentItems||[]).filter((p:any)=>p.type==='inputText').map((p:any)=>p.text)].filter(Boolean).join('\n\n'); }
  else if (item.type === 'fileChange') detail = (item.changes || []).map((c: any) => `${c.path}\n${c.diff || ''}`).join('\n\n');
  else detail = JSON.stringify(item.result || item.contentItems || item.prompt || item.arguments || item, null, 2);
  return { label, detail };
}
function followImage(){if(following&&!monitor.visible)scroller.scrollTop=scroller.scrollHeight;}
function renderItem(item: Item, parent: HTMLElement, key: string) {
  const threadId=selected||mainId,turnId=key.split(':')[0],detailKey=threadId+':'+key;
  const expanded=expandedItems.get(detailKey);
  if(expanded&&expanded.sourceVersion===item.detailVersion)item=expanded;
  else expandedItems.delete(detailKey);
  let el = itemViews.get(key);
  const conversational = ['userMessage', 'agentMessage', 'plan', 'imageGeneration', 'imageView'].includes(item.type);
  if (!el) {
    if (conversational) el = element('article', 'message ' + (item.type === 'userMessage' ? 'user' : 'assistant'));
    else { el=element('div','tool-item');const details=element('details','activity');details.append(element('summary'),element('pre'));details.open=parent.classList.contains('strip-content');el.append(details); }
    el.dataset.id = item.id; itemViews.set(key, el);
  }
  if (item.type === 'userMessage') {
    const text = (item.content || []).map((part: any) => part.type === 'text' ? part.text : part.type === 'image' || part.type === 'localImage' ? (imageIds(part).length?'':'[Image unavailable]') : `[${part.type}]`).join('\n');
    let body=el.querySelector<HTMLElement>('.user-text');if(!body){body=element('div','user-text');el.append(body);}if(body.textContent!==text)body.textContent=text;
    renderImages(el,imageIds(item),'Attached image',followImage);
  } else if (conversational) {
    el.dataset.author = item.type === 'plan' ? 'PLAN' : agentName(threadView()).toUpperCase();
    markdown(el, item.text || (item.type==='imageGeneration'?((item.failure?'Image generation did not complete.':'')|| (item.status==='inProgress'?'Creating an image…':'')):''));
    renderImages(el,imageIds(item),'Image from Codex',followImage);
  }
  else {
    const { label, detail } = activity(item);
    const summary = el.querySelector('summary')!;
    const status = item.status === 'inProgress' ? 'Running' : activityFailed(item) ? 'Failed' : item.status === 'completed' ? 'Done' : '';
    const duration = typeof item.durationMs === 'number' ? `${(item.durationMs / 1000).toFixed(1)}s` : '';
    const signature = JSON.stringify([label,status,duration]);
    if (el.dataset.summary !== signature) {
      el.dataset.summary = signature;
      summary.replaceChildren(element('span','activity-title',label));
      if (status || duration) summary.append(element('span','activity-status' + (status === 'Failed' ? ' failed' : ''),[status,duration].filter(Boolean).join(' · ')));
    }
    let links = el.querySelector('.agent-links');
    const ids: string[] = item.receiverThreadIds || (item.agentThreadId ? [item.agentThreadId] : []);
    if (ids.length && !links) { links = element('div','agent-links'); el.append(links); }
    if (links) {
      links.replaceChildren();
      for (const id of ids) if (isChild(id)) {
        const button = element('button','quiet-button',agentName(threads.get(id)) + ' ↗');
        button.onclick = () => { navigate(id,false); };
        links.append(button);
      }
    }
    const pre = el.querySelector('pre')!; if (pre.textContent !== detail) pre.textContent = detail;
    renderImages(el,imageIds(item),'Image from Codex',followImage);
  }
  if(item.type==='agentMessage'&&item.text&&!el.querySelector('.copy-answer')){
    const copy=element('button','icon-button copy-answer');
    copy.setAttribute('aria-label','Copy response');
    copy.title='Copy response';
    const icon='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v7a2 2 0 0 0 2 2"/></svg>';
    copy.innerHTML=icon;
    copy.onclick=async()=>{
      try{
        await navigator.clipboard.writeText(el!.dataset.source||'');
        copy.dataset.copied='true';copy.textContent='Copied';
        setTimeout(()=>{delete copy.dataset.copied;copy.innerHTML=icon;},1500);
      }catch{notice('Select the response to copy it.');}
    };
    el.append(copy);
  }
  if(item.detailAvailable&&!el.querySelector('.load-detail')){
    const button=element('button','quiet-button load-detail','Load full content');
    button.onclick=async()=>{button.disabled=true;try{expandedItems.set(detailKey,{...await api('item',{threadId,turnId,itemId:item.id}),sourceVersion:item.detailVersion});render();}catch(e){notice(String(e));}finally{button.disabled=false;}};
    el.append(button);
  }else if(!item.detailAvailable)el.querySelector('.load-detail')?.remove();
  if (el.parentElement !== parent) parent.append(el);
}
function renderStrip(items:Item[],parent:HTMLElement,key:string,live:boolean){
  const stub=items.find(item=>item.type==='historyActivity'),threadId=selected||mainId,turnId=key.split('/strip/')[0];
  const groupKey=threadId+':'+turnId+':'+stub?.id;
  const load=async()=>{
    if(!stub)return;
    let loaded=expandedActivity.get(groupKey);
    if(loaded?.loading)return;
    if(!loaded){loaded={items:[],cursor:null,loading:false};expandedActivity.set(groupKey,loaded);}
    loaded.loading=true;
    try{const page=await api('activity',{threadId,turnId,groupId:stub.id,cursor:loaded.cursor});
      const ids=new Set(loaded.items.map(item=>item.id));loaded.items.push(...page.items.filter((item:Item)=>!ids.has(item.id)));loaded.cursor=page.nextCursor;loaded.revision=stub.revision;
    }catch(e){notice(String(e));loaded.cursor=loaded.cursor||null;}finally{loaded.loading=false;schedule();}
  };
  let strip=stripViews.get(key);
  if(!strip){
    strip=element('details','work-strip');strip.dataset.strip=key;
    const summary=element('summary','strip-summary');summary.append(element('span','strip-spark','✳'),element('span','strip-headline'),element('span','strip-count'),element('span','strip-failures'),element('span','strip-chevron','›'));
    strip.append(summary,element('div','strip-content'));stripViews.set(key,strip);
    // Expanding the log is an explicit reading action. Streaming must not drag
    // the reader back to the bottom while they inspect this text.
    summary.addEventListener('click',()=>{following=false;});
    strip.addEventListener('toggle',()=>{if(strip?.open)render();else schedule();});
  }
  strip.classList.toggle('live',live);strip.dataset.live=String(live);
  const latest=items.at(-1)!,headline=latest.type==='reasoning'?reasoningText(latest):activity(latest).label;
  const label=strip.querySelector<HTMLElement>('.strip-headline')!;
  if(label.textContent!==headline){
    const changedItem=label.dataset.item!==latest.id;label.textContent=headline;label.title=headline;label.dataset.item=latest.id;
    // Animate only when the observed item changes, never on every text token.
    if(changedItem&&live&&!matchMedia('(prefers-reduced-motion: reduce)').matches)label.animate([{opacity:.3,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],{duration:180,easing:'ease-out'});
  }
  const count=stub?.count??items.length;strip.querySelector('.strip-count')!.textContent=`${count} ${count===1?'entry':'entries'}`;
  const failures=stub?.failures??items.filter(activityFailed).length,badge=strip.querySelector<HTMLElement>('.strip-failures')!;badge.hidden=!failures;badge.textContent=`${failures} failed`;
  strip.querySelector('.strip-spark')!.setAttribute('aria-label',live?'In progress':'Recorded activity');
  const shown=stub?(expandedActivity.get(groupKey)?.items||[]):items;
  const content=strip.querySelector<HTMLElement>('.strip-content')!,keep=new Set(shown.map(i=>i.id));
  if(strip.open)for(const item of shown)renderItem(item,content,`${turnId}:${item.id}`);
  if(stub&&strip.open){
    if(!expandedActivity.has(groupKey))void load();
    const loaded=expandedActivity.get(groupKey);let more=content.querySelector<HTMLButtonElement>('.more-activity');
    if(!loaded||loaded.loading||loaded.cursor||loaded.items.length<(stub.count||0)||loaded.revision!==stub.revision){if(!more){more=element('button','quiet-button more-activity');content.append(more);}more.textContent=loaded?.loading?'Loading…':loaded?.revision!==stub.revision&&loaded?.items.length?'Refresh activity':loaded?'Load more activity':'Load activity';more.disabled=!!loaded?.loading;more.onclick=()=>{
      if(loaded&&loaded.revision!==stub.revision){for(const item of loaded.items)expandedItems.delete(threadId+':'+turnId+':'+item.id);loaded.items=[];loaded.cursor=null;}
      else if(loaded&&!loaded.cursor&&loaded.items.length)loaded.cursor=loaded.items.at(-1)!.id;
      void load();};}
    else more?.remove();
  }
  for(const child of [...content.children] as HTMLElement[])if(child.dataset.id&&!keep.has(child.dataset.id))child.remove();
  if(strip.parentElement!==parent)parent.append(strip);
  return strip;
}
let renderedThread: string | null = null;
function render() {
  scheduled = false;
  const thread = threadView();
  const viewing = selected || mainId;
  const switching=renderedThread!==viewing;
  if(switching) {
    if(renderedThread){
      if(following)positions.delete(renderedThread);
      else positions.set(renderedThread,scroller.scrollTop);
    }
    renderedThread = viewing; messages.replaceChildren(); turnViews.clear(); itemViews.clear(); stripViews.clear(); following = !positions.has(viewing||"");
  }
  const keepTurns = new Set<string>(),keepStrips=new Set<string>(),keepItems=new Set<string>();
  let liveStrip=false;
  for (const [turnIndex, turn] of (thread?.turns || []).entries()) {
    keepTurns.add(turn.id);
    let block = turnViews.get(turn.id);
    if (!block) { block = element('section','turn'); turnViews.set(turn.id,block); }
    // Inserting before the next sibling retains DOM nodes and open tool details.
    if (messages.children[turnIndex] !== block) messages.insertBefore(block, messages.children[turnIndex] || null);
    const entries=chatEntries(turn.items||[]),keep=new Set<HTMLElement>();
    for(const [index,entry] of entries.entries()){
      let node:HTMLElement;
      if(entry.type==='message'){
        const key=`${turn.id}:${entry.id}`;keepItems.add(key);renderItem(entry.item,block,key);node=itemViews.get(key)!;
      }else{
        const key=`${turn.id}/strip/${entry.id}`;keepStrips.add(key);for(const item of entry.items){keepItems.add(`${turn.id}:${item.id}`);if(item.type==='historyActivity')for(const loaded of expandedActivity.get(viewing+':'+turn.id+':'+item.id)?.items||[])keepItems.add(`${turn.id}:${loaded.id}`);}
        const live=turn.status==='inProgress'&&turn===thread?.turns.at(-1)&&index===entries.length-1;
        liveStrip ||= live;node=renderStrip(entry.items,block,key,live);
      }
      keep.add(node);if(block.children[index]!==node)block.insertBefore(node,block.children[index]||null);
    }
    for(const node of [...block.children] as HTMLElement[])if((node.dataset.id||node.dataset.strip)&&!keep.has(node))node.remove();
    if (turn.plan?.length) {
      let plan = block.querySelector('.turn-plan');
      if (!plan) { plan = element('div','turn-plan'); block.append(plan); }
      plan.replaceChildren(element('div','plan-heading','PLAN'));
      for (const step of turn.plan) plan.append(element('div','plan-step ' + step.status,`${step.status === 'completed' ? '✓' : step.status === 'inProgress' ? '◉' : '○'}  ${step.step}`));
    }
    if (turn.error) {
      let error = block.querySelector('.turn-error');
      if (!error) { error = element('p','notice turn-error'); block.append(error); }
      error.textContent = turn.error.message || 'This turn could not finish.';
    }
  }
  for (const [id, node] of turnViews) if (!keepTurns.has(id)) { node.remove(); turnViews.delete(id); }
  for(const [key,node] of stripViews)if(!keepStrips.has(key)){node.remove();stripViews.delete(key);}
  for(const [key,node] of itemViews)if(!keepItems.has(key)){node.remove();itemViews.delete(key);}
  $('loading').hidden=initialized;
  $('welcome').hidden = !initialized || !!thread?.turns.some(t => t.items.length);
  const active = activeTurn(thread);
  $('working').hidden = liveStrip || (!active && thread?.status?.type !== 'active');
  $('working').lastElementChild!.textContent = agentName(thread) + ' is working';
  $('view-heading').hidden = !selected || selected === mainId;
  $('view-name').textContent = agentName(thread);
  $('view-status').textContent = thread ? agentStatus(thread) : 'Loading';
  $('welcome').hidden ||= !!selected && selected !== mainId;
  $('older').hidden = !cursors[viewing || ''];
  const readonly = !!selected && selected !== mainId;
  $('readonly').hidden = !readonly; $('compose').hidden = readonly;
  input.placeholder=active?'Send a follow-up…':'Message Codex…';
  $('stop').hidden = !active || readonly;
  updateSend();
  $<HTMLButtonElement>('stop').disabled = !online || sending;
  $('pending-actions').hidden = !pending || sending;
  imageComposer.update(online&&imageSupport,sending||!!pending);
  renderQuestions(); renderAgents();
  if(switching&&!following)scroller.scrollTop=positions.get(viewing||'')||0;
  if(following&&!monitor.visible)scroller.scrollTop=scroller.scrollHeight;
  $('jump').hidden = following || monitor.visible || scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop<70;
}
function schedule() { if (!scheduled) { scheduled = true; setTimeout(render, 60); } }
let agentsSignature = '';
function renderAgents() {
  const signature = JSON.stringify([mainId, selected, [...threads.values()].map(t => [t.id, t.parentThreadId, t.name, t.agentNickname, t.agentRole, t.preview, agentActivity(t,threads)])]);
  if (signature === agentsSignature) return;
  agentsSignature = signature;
  const fragment = document.createDocumentFragment();
  const list = [...threads.values()].filter(t => t.id === mainId || isChild(t.id));
  list.sort((a,b) => Number(b.id === mainId) - Number(a.id === mainId));
  if (!list.length) list.push({ id: '', turns: [] });
  for (const [index,t] of list.entries()) {
    if (index === 1) fragment.append(element('div','agent-section','SUB-AGENTS'));
    const button = element('button', 'agent' + ((selected || mainId || '') === t.id ? ' selected' : '') + (index ? ' child' : ''));
    button.append(element('span','agent-icon',index ? '↳' : '✳'));
    const text = element('span');
    text.append(element('span','agent-title',index ? agentName(t) : 'Codex'));
    text.append(element('span','agent-status',index ? [agentStatus(t), t.agentRole].filter(Boolean).join(' · ') : 'Your conversation'));
    if (index) { const task = agentActivity(t,threads).task || t.preview; if (task) text.append(element('span','agent-preview',task)); }
    button.dataset.status = agentStatus(t).toLowerCase();
    button.setAttribute('aria-current', (selected || mainId) === t.id ? 'page' : 'false');
    button.append(text);
    button.onclick = async () => {
      navigate(t.id,false);
    };
    fragment.append(button);
  }
  $('agents').replaceChildren(fragment);
}
function isChild(id: string) {
  const seen = new Set<string>(); let t = threads.get(id);
  while (t?.parentThreadId && !seen.has(t.id)) { if (t.parentThreadId === mainId) return true; seen.add(t.id); t = threads.get(t.parentThreadId); }
  return false;
}
function renderQuestions() {
  const ids = new Set<string>();
  for (const request of requests.values()) {
    if (selected && selected !== mainId) continue;
    if (request.params.threadId !== mainId) continue;
    ids.add(request.id);
    if ([...$('questions').children].some(n => (n as HTMLElement).dataset.request === request.id)) continue;
    const form = element('form','question'); form.dataset.request = request.id;
    if (request.method !== 'item/tool/requestUserInput') {
      form.append(element('p','','Codex needs input in the native terminal.')); $('questions').append(form); continue;
    }
    const fields = new Map<string, HTMLInputElement>();
    for (const q of request.params.questions || []) {
      form.append(element('h3','',q.question));
      const field = element('input'); field.type = 'text'; field.maxLength = 8000; field.placeholder = 'Your answer'; field.required = true; field.setAttribute('aria-label',q.question); fields.set(q.id,field);
      for (const option of q.options || []) {
        const label = element('label'); const radio = element('input'); radio.type = 'radio'; radio.name = q.id; radio.value = option.label;
        radio.onchange = () => field.value = option.label;
        label.append(radio,document.createTextNode(' ' + option.label)); form.append(label);
      }
      form.append(field);
    }
    const button = element('button','primary','Send answer'); button.type = 'submit'; form.append(button);
    form.onsubmit = async event => { event.preventDefault(); button.disabled = true;
      try { await api('answer',{ id:request.id, answers:Object.fromEntries([...fields].map(([id,field])=>[id,[field.value]])) }); button.textContent = 'Sent'; }
      catch(e) { notice(String(e)); button.disabled = false; }
    };
    $('questions').append(form);
  }
  for (const el of [...$('questions').children] as HTMLElement[]) if (!ids.has(el.dataset.request!)) el.remove();
}
function connection(connected: boolean) {
  online = connected;
  monitor.setOnline(connected);
  const node = $('connection'); node.classList.toggle('online',connected); node.replaceChildren(element('i'),document.createTextNode(connected ? 'Connected' : 'Reconnecting'));
  schedule();
}
function connect() {
  stream?.close(); stream = new EventSource('/codex/api/events');
  stream.onerror = () => {
    connection(false);
    // EventSource hides HTTP status. Check authentication without replaying sends.
    if (!authCheck) { authCheck = true; void api('session').catch(error => notice(error.message)).finally(() => setTimeout(() => authCheck = false, 5000)); }
  };
  const on = (type: string, fn: (data: any)=>void) => stream!.addEventListener(type,event => { fn(JSON.parse((event as MessageEvent).data)); schedule(); });
  on('snapshot',data => {
    initialized=true;
    imageSupport=data.capabilities?.images===true;paginatedHistory=data.capabilities?.history===true;
    monitor.replace(data.trace);
    const sameMain=mainId===data.mainId;
    if(!sameMain){threads.clear();historyLoaded.clear();cursors={};expandedItems.clear();expandedActivity.clear();}
    mainId=data.mainId;
    for(const t of data.threads)mergeThread(t);
    const ids=new Set(data.threads.map((t:Thread)=>t.id));for(const id of threads.keys())if(!ids.has(id))threads.delete(id);
    for(const [id,cursor] of Object.entries(data.cursors||{}))if(!historyLoaded.has(id))cursors[id]=cursor as string|null;
    requests=new Map(data.requests.map((r:any)=>[r.id,r]));
    if (selected && !threads.has(selected)) selected = null;
    $('app-name').textContent = data.app; document.title = `${data.app} · Codex`;
    connection(data.ready);
    void refreshAgent();
    if (pending) notice('A message is awaiting delivery confirmation. Check delivery before sending it again.');
    else notice('');
  });
  on('unavailable',()=>{connection(false);notice('Waiting for Codex to reconnect…');});
  on('threadPatch',patch=>{
    const thread=threads.get(patch.id);if(!thread){threads.set(patch.id,patch);return;}
    const {turns:updates,...meta}=patch;Object.assign(thread,meta);
    for(const update of updates){const index=thread.turns.findIndex(t=>t.id===update.id),old=index<0?undefined:thread.turns[index];
      const items=new Map((old?.items||[]).map(i=>[i.id,i]));for(const item of update.items)items.set(item.id,item);
      const {itemOrder,...turn}=update;
      const first=old?.items.findIndex(i=>i.id===itemOrder[0])??-1;
      turn.items=[...(first>0?old!.items.slice(0,first):[]),...itemOrder.map((id:string)=>items.get(id)).filter(Boolean)];
      if(index<0)thread.turns.push(turn);else thread.turns[index]=turn;
    }
    connection(true);
  });
  on('traceSnapshot',data=>monitor.replace(data));
  on('trace',data => monitor.update(data));
  on('thread',t => { mergeThread(t); });
  on('main',data => { if (selected === mainId) selected = null; mainId = data.mainId; });
  on('cursor',data => {if(!historyLoaded.has(data.id))cursors[data.id] = data.cursor;});
  on('native',data => { const thread = threads.get(data.params.threadId); if (thread) applyEvent(thread,data.method,data.params,Infinity); });
  on('request',r => requests.set(r.id,r));
  on('resolved',r => requests.delete(r.id));
}
async function submitPending() {
  if (!pending || sending) return;
  sending = true; schedule(); notice('Sending…');
  try {
    const result = await api('send',pending);
    if (result.status === 'accepted') { imageComposer.clear(pending.images||[]); if (input.value === pending.text) input.value = ''; savePending(null); saveDraft(); notice(); following = true; }
    else if (result.status === 'rejected') { savePending(null); notice(result.error || 'Codex could not accept that message. You can edit and send it again.'); }
    else notice('Delivery is uncertain. Check the conversation or terminal before sending this instruction again.');
  } catch(e) { notice('Could not confirm delivery. Your message and attachments are saved; use Check delivery when connected.'); }
  finally { sending = false; resize(); schedule(); }
}
$('compose').onsubmit = event => {
  event.preventDefault();
  if (!online || sending || pending || imageComposer.uploading || (!imageSupport&&imageComposer.ids.length>0) || (!input.value.trim()&&!imageComposer.ids.length)) return;
  savePending({ id:crypto.randomUUID(), text:input.value.trim(), ...(imageComposer.ids.length?{images:imageComposer.ids}:{}), threadId:mainId, expectedTurnId:activeTurn(threads.get(mainId || ''))?.id || null });
  input.value = pending.text; void submitPending();
};
$('check-delivery').onclick = () => void submitPending();
$('dismiss-pending').onclick = () => { savePending(null); notice('Kept as a draft. Check that Codex has not already received it before sending again.'); schedule(); };
$('stop').onclick = async () => { try { await api('interrupt',{threadId:mainId,turnId:activeTurn(threads.get(mainId || ''))?.id}); } catch(e) { notice(String(e)); } };
function saveDraft() { try { sessionStorage.setItem('structure-codex-draft',input.value); } catch {} }
function resize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight,180) + 'px'; }
function updateSend(){
  $<HTMLButtonElement>('send').disabled=!online||sending||!!pending||imageComposer.uploading||(!imageSupport&&imageComposer.ids.length>0)||(!input.value.trim()&&!imageComposer.ids.length);
}
input.oninput=()=>{saveDraft();resize();updateSend();};
$('send').addEventListener('pointerdown',event=>{if(document.activeElement===input)event.preventDefault();});
const viewport=window.visualViewport;
function fitViewport(){
  if(!viewport||viewport.scale!==1)return;
  $('shell').style.setProperty('--visible-height',viewport.height+'px');
  $('shell').style.setProperty('--visible-top',viewport.offsetTop+'px');
  resize();
}
viewport?.addEventListener('resize',fitViewport);
viewport?.addEventListener('scroll',fitViewport);
fitViewport();
new ResizeObserver(()=>{if(following&&!monitor.visible)scroller.scrollTop=scroller.scrollHeight;}).observe(scroller);
input.onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer: coarse)').matches) { event.preventDefault(); $<HTMLFormElement>('compose').requestSubmit(); } };
scroller.onscroll = () => {
  if(monitor.visible)return;
  following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 70; $('jump').hidden = following;
  if(!following&&scroller.scrollTop<160)void loadOlder();
};
$('jump').onclick = () => { following = true; scroller.scrollTop = scroller.scrollHeight; $('jump').hidden = true; };
async function loadOlder() {
  const id=selected||mainId,cursor=id&&cursors[id];
  if(!id||!cursor||historyLoading.has(id))return;
  historyLoading.add(id);const button=$<HTMLButtonElement>('older');button.disabled=true;button.textContent='Loading earlier messages…';
  try{
    const page=await api('history',{threadId:id,cursor});
    const thread=threads.get(id);if(!thread)return;
    const earlier:Turn[]=paginatedHistory?page.data:[...page.data].reverse();
    const existing=new Map(thread.turns.map(t=>[t.id,t]));
    const oldHeight=scroller.scrollHeight,oldTop=scroller.scrollTop;
    const keepFollowing=following&&oldHeight>scroller.clientHeight+70;
    for(const t of earlier){const old=existing.get(t.id);if(old){const ids=new Set(old.items.map(i=>i.id));old.items=[...t.items.filter(i=>!ids.has(i.id)),...old.items];}}
    thread.turns=[...earlier.filter(t=>!existing.has(t.id)),...thread.turns];cursors[id]=page.nextCursor;historyLoaded.add(id);
    if((selected||mainId)===id){following=keepFollowing;render();if(!following)scroller.scrollTop=oldTop+scroller.scrollHeight-oldHeight;}
  }catch(e){notice(String(e));}finally{historyLoading.delete(id);button.disabled=false;button.textContent='Load earlier messages';}
}
$('older').onclick=()=>void loadOlder();
function closeDrawer(){
  if($('drawer').inert)return;
  $('drawer').classList.remove('open');
  $('drawer').inert=true;
  $('shell').inert=false;
  $('scrim').hidden=true;
  $('menu').setAttribute('aria-expanded','false');
  $('menu').focus({preventScroll:true});
}
function openDrawer(){
  $('shell').inert=true;
  $('drawer').inert=false;
  $('drawer').classList.add('open');
  $('scrim').hidden=false;
  $('menu').setAttribute('aria-expanded','true');
  $('close-drawer').focus({preventScroll:true});
}
function dismissDrawer(){
  if(history.state?.drawer)history.back();
  else closeDrawer();
}
$('menu').onclick=()=>{history.pushState({drawer:true},'');openDrawer();};
$('close-drawer').onclick=dismissDrawer;
$('scrim').onclick=dismissDrawer;
let touchStart:Touch|undefined;
$('drawer').addEventListener('touchstart',event=>{touchStart=event.touches[0];},{passive:true});
$('drawer').addEventListener('touchend',event=>{
  const end=event.changedTouches[0];
  if(touchStart&&touchStart.clientX-end.clientX>70&&Math.abs(touchStart.clientY-end.clientY)<45)dismissDrawer();
  touchStart=undefined;
});
document.addEventListener('keydown',event => {
  if(event.key==='Escape'&&!document.querySelector('dialog[open]')){
    if(!$('drawer').inert)dismissDrawer();
    else if(monitor.visible)backToChat();
  }
  if (event.key === 'Tab' && $('drawer').classList.contains('open')) {
    const nodes = [...$('drawer').querySelectorAll<HTMLElement>('button')]; const first = nodes[0], last = nodes.at(-1)!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
$('return-main').onclick=()=>navigate(null,false,true);
function showLogin() {
  stream?.close();activityStream?.close(); connection(false); const dialog = $<HTMLDialogElement>('login'); if (!dialog.open) dialog.showModal();
  $('login-form').hidden=true; $('google-login').hidden=true;
  $('login-description').textContent='Checking workspace sign-in…';
  void fetch('/codex/api/auth').then(r=>r.json()).then(auth=>{
    if(auth.mode === 'google' || auth.url) {
      $('login-form').hidden=true; $('google-login').hidden=false;
      $('login-description').textContent=auth.mode==='google'?'Your Google sign-in could not be verified. Refresh to try again.':'Open your workspace with Google sign-in.';
      $('google-login').textContent=auth.mode==='google'?'Refresh sign-in':'Sign in with Google';
      $('google-login').onclick=()=>{ if(auth.mode==='google')location.reload();else location.assign(auth.url); };
    } else {
      $('login-form').hidden=false;
      $('login-description').textContent='Open the local sign-in link printed by structure web, or enter its access key.';
    }
  }).catch(()=>{ $('login-description').textContent='Unable to check sign-in. Refresh to reconnect.'; });
}
$('login-form').onsubmit = async event => {
  event.preventDefault();
  try { await api('login',{key:$<HTMLInputElement>('key').value.trim()}); $<HTMLInputElement>('key').value = ''; $<HTMLDialogElement>('login').close(); connect(); }
  catch(e) { $('login-error').textContent = e instanceof Error ? e.message : String(e); }
};
async function start() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = fragment.get('key');
  if (key) { history.replaceState(null,'',location.pathname); try { await api('login',{key}); } catch(e) { showLogin(); $('login-error').textContent = String(e); return; } }
  try { await api('session'); connect(); }
  catch(e) { if (!$<HTMLDialogElement>('login').open) { notice(e instanceof Error ? e.message : 'Waiting for Codex.'); connect(); } }
}
document.addEventListener('visibilitychange',()=>{ if (!document.hidden && !$<HTMLDialogElement>('login').open && (!stream||stream.readyState===EventSource.CLOSED)) connect(); });
window.addEventListener('online',()=>{ if (!$<HTMLDialogElement>('login').open && (!stream||stream.readyState===EventSource.CLOSED)) connect(); });
resize(); schedule(); void start();
