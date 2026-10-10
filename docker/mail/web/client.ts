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
let authCheck = false;
const monitor = new ActivityView(id => {if(id)selected=id===mainId?null:id;showMonitor(false);schedule();void refreshAgent();});
function showMonitor(open:boolean) {
  open?monitor.show():monitor.hide();
  scroller.hidden=open;
  document.querySelector<HTMLElement>('.composer-area')!.hidden=open;
  if(open)$('jump').hidden=true;
  closeDrawer();
}
$('open-activity').onclick=()=>showMonitor(true);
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
  const old = threads.get(t.id);
  if (old?.turns.length && t.turns.length) {
    const first = old.turns.findIndex(turn => turn.id === t.turns[0].id);
    if (first > 0) t.turns = [...old.turns.slice(0,first), ...t.turns];
  }
  threads.set(t.id,t);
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
        button.onclick = () => { selected = id; schedule(); void refreshAgent(); };
        links.append(button);
      }
    }
    const pre = el.querySelector('pre')!; if (pre.textContent !== detail) pre.textContent = detail;
    renderImages(el,imageIds(item),'Image from Codex',followImage);
  }
  if (el.parentElement !== parent) parent.append(el);
}
function renderStrip(items:Item[],parent:HTMLElement,key:string,live:boolean){
  let strip=stripViews.get(key);
  if(!strip){
    strip=element('details','work-strip');strip.dataset.strip=key;
    const summary=element('summary','strip-summary');summary.append(element('span','strip-spark','✳'),element('span','strip-headline'),element('span','strip-count'),element('span','strip-failures'),element('span','strip-chevron','›'));
    strip.append(summary,element('div','strip-content'));stripViews.set(key,strip);
    // Expanding the log is an explicit reading action. Streaming must not drag
    // the reader back to the bottom while they inspect this text.
    summary.addEventListener('click',()=>{following=false;});
  }
  strip.classList.toggle('live',live);strip.dataset.live=String(live);
  const latest=items.at(-1)!,headline=latest.type==='reasoning'?reasoningText(latest):activity(latest).label;
  const label=strip.querySelector<HTMLElement>('.strip-headline')!;
  if(label.textContent!==headline){
    const changedItem=label.dataset.item!==latest.id;label.textContent=headline;label.title=headline;label.dataset.item=latest.id;
    // Animate only when the observed item changes, never on every text token.
    if(changedItem&&live&&!matchMedia('(prefers-reduced-motion: reduce)').matches)label.animate([{opacity:.3,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],{duration:180,easing:'ease-out'});
  }
  strip.querySelector('.strip-count')!.textContent=`${items.length} ${items.length===1?'entry':'entries'}`;
  const failures=items.filter(activityFailed).length,badge=strip.querySelector<HTMLElement>('.strip-failures')!;badge.hidden=!failures;badge.textContent=`${failures} failed`;
  strip.querySelector('.strip-spark')!.setAttribute('aria-label',live?'In progress':'Recorded activity');
  const content=strip.querySelector<HTMLElement>('.strip-content')!,keep=new Set(items.map(i=>i.id));
  for(const item of items)renderItem(item,content,`${key.split('/strip/')[0]}:${item.id}`);
  for(const child of [...content.children] as HTMLElement[])if(child.dataset.id&&!keep.has(child.dataset.id))child.remove();
  if(strip.parentElement!==parent)parent.append(strip);
  return strip;
}
let renderedThread: string | null = null;
function render() {
  scheduled = false;
  const thread = threadView();
  const viewing = selected || mainId;
  if (renderedThread !== viewing) {
    renderedThread = viewing; messages.replaceChildren(); turnViews.clear(); itemViews.clear(); stripViews.clear(); following = true;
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
        const key=`${turn.id}/strip/${entry.id}`;keepStrips.add(key);for(const item of entry.items)keepItems.add(`${turn.id}:${item.id}`);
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
  $('welcome').hidden = !!thread?.turns.some(t => t.items.length);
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
  $('composer-label').textContent = active ? 'Send a follow-up to the current turn' : 'One conversation. Wherever you are.';
  $('stop').hidden = !active || readonly;
  $<HTMLButtonElement>('send').disabled = !online || sending || !!pending || imageComposer.uploading || (!imageSupport&&imageComposer.ids.length>0) || (!input.value.trim()&&!imageComposer.ids.length);
  $<HTMLButtonElement>('stop').disabled = !online || sending;
  $('pending-actions').hidden = !pending || sending;
  imageComposer.update(online&&imageSupport,sending||!!pending);
  renderQuestions(); renderAgents();
  if (following) scroller.scrollTop = scroller.scrollHeight;
  $('jump').hidden = following || monitor.visible;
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
      selected = t.id || null; showMonitor(false); schedule();
      void refreshAgent();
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
    if (!authCheck) { authCheck = true; void api('state').catch(error => notice(error.message)).finally(() => setTimeout(() => authCheck = false, 5000)); }
  };
  const on = (type: string, fn: (data: any)=>void) => stream!.addEventListener(type,event => { fn(JSON.parse((event as MessageEvent).data)); schedule(); });
  on('snapshot',data => {
    imageSupport=data.capabilities?.images===true;
    monitor.replace(data.trace);
    mainId = data.mainId; threads = new Map(data.threads.map((t:Thread)=>[t.id,t])); cursors = data.cursors; requests = new Map(data.requests.map((r:any)=>[r.id,r]));
    if (selected && !threads.has(selected)) selected = null;
    $('app-name').textContent = data.app; document.title = `${data.app} · Codex`;
    connection(data.ready);
    void refreshAgent();
    if (pending) notice('A message is awaiting delivery confirmation. Check delivery before sending it again.');
    else notice('');
  });
  on('traceSnapshot',data=>monitor.replace(data));
  on('trace',data => monitor.update(data));
  on('thread',t => { mergeThread(t); });
  on('main',data => { if (selected === mainId) selected = null; mainId = data.mainId; });
  on('cursor',data => cursors[data.id] = data.cursor);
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
input.oninput = () => { saveDraft(); resize(); schedule(); };
input.onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer: coarse)').matches) { event.preventDefault(); $<HTMLFormElement>('compose').requestSubmit(); } };
scroller.onscroll = () => { following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 70; $('jump').hidden = following; };
$('jump').onclick = () => { following = true; scroller.scrollTop = scroller.scrollHeight; $('jump').hidden = true; };
$('older').onclick = async () => {
  const id = selected || mainId; if (!id || !cursors[id]) return;
  const button = $<HTMLButtonElement>('older'); button.disabled = true;
  const oldHeight = scroller.scrollHeight, oldTop = scroller.scrollTop;
  try { const page = await api('history',{threadId:id,cursor:cursors[id]});
    const thread = threads.get(id)!; const existing = new Set(thread.turns.map(t=>t.id));
    thread.turns = [...page.data.reverse().filter((t:Turn)=>!existing.has(t.id)),...thread.turns]; cursors[id] = page.nextCursor;
    following = false; render(); scroller.scrollTop = oldTop + scroller.scrollHeight - oldHeight;
  } catch(e) { notice(String(e)); } finally { button.disabled = false; }
};
function closeDrawer() { $('drawer').classList.remove('open'); $('drawer').inert = true; $('scrim').hidden = true; $('menu').setAttribute('aria-expanded','false'); $('menu').focus(); }
$('menu').onclick = () => { $('drawer').inert = false; $('drawer').classList.add('open'); $('scrim').hidden = false; $('menu').setAttribute('aria-expanded','true'); $('close-drawer').focus(); };
$('close-drawer').onclick = closeDrawer; $('scrim').onclick = closeDrawer;
document.addEventListener('keydown',event => {
  if (event.key === 'Escape') closeDrawer();
  if (event.key === 'Tab' && $('drawer').classList.contains('open')) {
    const nodes = [...$('drawer').querySelectorAll<HTMLElement>('button')]; const first = nodes[0], last = nodes.at(-1)!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
$('return-main').onclick = () => { selected = null; schedule(); };
function showLogin() {
  stream?.close(); connection(false); const dialog = $<HTMLDialogElement>('login'); if (!dialog.open) dialog.showModal();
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
  try { await api('state'); connect(); }
  catch(e) { if (!$<HTMLDialogElement>('login').open) { notice(e instanceof Error ? e.message : 'Waiting for Codex.'); connect(); } }
}
document.addEventListener('visibilitychange',()=>{ if (!document.hidden && !$<HTMLDialogElement>('login').open) connect(); });
window.addEventListener('online',()=>{ if (!$<HTMLDialogElement>('login').open) connect(); });
resize(); schedule(); void start();
