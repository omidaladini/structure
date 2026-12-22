import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { Thread, Turn, Item } from './state.js';

export const HISTORY_PAGE_SIZE = 20;
const PAGE_BYTES = 192_000;
type Cursor = { thread: string; turn: string; entry: string | null };
type Row = { id: string; previous: string | null; upstream: string | null; meta: string };
const encode = (value: Cursor) => Buffer.from(JSON.stringify(value)).toString('base64url');
const hasImages=(value:any,depth=0):boolean=>!!value&&typeof value==='object'&&depth<12&&(!!value.structureImages?.length||Object.values(value).some(v=>hasImages(v,depth+1)));
const conversational = (item: Item) => ['userMessage','agentMessage','plan','imageView','imageGeneration'].includes(item.type) || hasImages(item);
function preview(value: any, limit = 1000, depth = 0): any {
  if (typeof value === 'string') return value.length > limit ? value.slice(0, limit) + '…' : value;
  if (depth > 10) return null;
  if (Array.isArray(value)) return value.slice(0, 40).map(v => preview(v, limit, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,preview(v,limit,depth+1)]));
  return value;
}
function compactItem(item: Item): Item {
  let small = preview(item, conversational(item) ? 6000 : 1000);
  if(Buffer.byteLength(JSON.stringify(small))>12_000){
    small=preview(item,200);
    if(Buffer.byteLength(JSON.stringify(small))>12_000)small={id:item.id,type:item.type,status:item.status,text:String(item.text||'').slice(0,2000),content:[{type:'text',text:'Large message. Load full content to read it.'}]};
  }
  small.id=item.id;small.type=item.type;
  if (JSON.stringify(small) !== JSON.stringify(item)) {small.detailAvailable=true;small.detailVersion=createHash('sha256').update(JSON.stringify(item)).digest('hex');}
  return small;
}

// Native history remains authoritative. This indexed, disposable cache avoids
// rescanning transcripts or asking Codex for a page already fetched by a viewer.
export class HistoryCache {
  private db: DatabaseSync;
  private pending = new Map<string,Promise<void>>();
  private signatures = new Map<string,string>();
  constructor(file: string, private fetchOlder: (thread: string, cursor: string) => Promise<any>) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, latest TEXT, meta TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fingerprints(thread TEXT, turn TEXT, value TEXT NOT NULL, PRIMARY KEY(thread,turn));
      CREATE TABLE IF NOT EXISTS turns(thread TEXT, id TEXT, previous TEXT, upstream TEXT, meta TEXT NOT NULL, PRIMARY KEY(thread,id));
      CREATE TABLE IF NOT EXISTS entries(thread TEXT, turn TEXT, id TEXT, position INTEGER, body TEXT NOT NULL, PRIMARY KEY(thread,turn,id));
      CREATE INDEX IF NOT EXISTS entry_order ON entries(thread,turn,position);
      CREATE TABLE IF NOT EXISTS items(thread TEXT, turn TEXT, id TEXT, position INTEGER, group_id TEXT, body TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY(thread,turn,id));
      CREATE INDEX IF NOT EXISTS item_order ON items(thread,turn,group_id,position);`);
    const version=(this.db.prepare('PRAGMA user_version').get() as any).user_version;
    if(version<1)this.db.exec('DELETE FROM fingerprints; PRAGMA user_version=1');
  }
  close() { this.db.close(); }
  ingest(thread: Thread, upstream?: string | null, historical = false) {
    const {turns, ...metadata}=thread;
    const old=this.db.prepare('SELECT latest FROM threads WHERE id=?').get(thread.id) as any;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO threads VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET latest=excluded.latest,meta=excluded.meta')
        .run(thread.id,historical ? old?.latest || turns.at(-1)?.id || null : turns.at(-1)?.id || old?.latest || null,JSON.stringify(metadata));
      let previous: string | null=null;
      for (const turn of turns) {
        const existing=this.turn(thread.id,turn.id);
        const meta={...turn,items:undefined};
        this.db.prepare('INSERT INTO turns VALUES(?,?,?,?,?) ON CONFLICT(thread,id) DO UPDATE SET previous=excluded.previous,upstream=excluded.upstream,meta=excluded.meta')
          .run(thread.id,turn.id,previous || existing?.previous || null,previous ? null : upstream === undefined ? existing?.upstream || null : upstream,JSON.stringify(meta));
        const signature=createHash('sha256').update(JSON.stringify(turn.items)).digest('hex'),key=thread.id+'/'+turn.id;
        if((this.signatures.get(key)||(this.db.prepare('SELECT value FROM fingerprints WHERE thread=? AND turn=?').get(thread.id,turn.id) as any)?.value)!==signature){
          this.db.prepare('DELETE FROM entries WHERE thread=? AND turn=?').run(thread.id,turn.id);
          this.db.prepare('DELETE FROM items WHERE thread=? AND turn=?').run(thread.id,turn.id);
          const entries:Item[]=[];let group:Item|undefined;
          for (const [position,item] of turn.items.entries()) {
            if(conversational(item)){group=undefined;entries.push(compactItem(item));}
            else {
              if(!group){group={id:'activity:'+item.id,type:'historyActivity',count:0,failures:0,label:'Activity',status:item.status};entries.push(group);}
              group.revision=createHash('sha256').update(String(group.revision||'')).update(JSON.stringify(item)).digest('hex');
              group.count++;group.failures+=Number(item.status==='failed'||!!item.error||!!item.exitCode);
              group.label=String(item.type==='reasoning' ? (item.summary||[]).join(' ') || 'Thoughts' : item.command || item.tool || item.type).slice(0,180);
              group.status=item.status;
            }
            this.db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?)').run(thread.id,turn.id,item.id,position,group?.id || null,JSON.stringify(item),JSON.stringify(compactItem(item)));
          }
          for(const [position,entry] of entries.entries())this.db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)').run(thread.id,turn.id,entry.id,position,JSON.stringify(entry));
          // Bound process memory; full bodies live in SQLite, not the index.
          this.db.prepare('INSERT INTO fingerprints VALUES(?,?,?) ON CONFLICT(thread,turn) DO UPDATE SET value=excluded.value').run(thread.id,turn.id,signature);
          this.signatures.set(key,signature);
          while(this.signatures.size>32)this.signatures.delete(this.signatures.keys().next().value!);
        }
        previous=turn.id;
      }
      this.db.exec('COMMIT');
    } catch(error){this.db.exec('ROLLBACK');this.signatures.clear();throw error;}
  }
  private turn(thread:string,id:string):Row|undefined {return this.db.prepare('SELECT * FROM turns WHERE thread=? AND id=?').get(thread,id) as Row|undefined;}
  private start(thread:string,cursor?:string|null):Cursor|null {
    if(cursor){
      if(typeof cursor!=='string'||cursor.length>4096)throw Error('Invalid history cursor');
      let value:Cursor;try{value=JSON.parse(Buffer.from(cursor,'base64url').toString());}catch{throw Error('Invalid history cursor');}
      if(value.thread!==thread||typeof value.turn!=='string'||!(value.entry===null||typeof value.entry==='string')||!this.turn(thread,value.turn))throw Error('Invalid history cursor');
      return value;
    }
    const row=this.db.prepare('SELECT latest FROM threads WHERE id=?').get(thread) as any;
    return row?.latest?{thread,turn:row.latest,entry:null}:null;
  }
  cachedPage(thread:string,cursor?:string|null) {
    let at=this.start(thread,cursor),count=0,bytes=0;
    const data:Turn[]=[],seen=new Set<string>();let nextCursor:string|null=null,gap:Row|undefined;
    while(at && !seen.has(at.turn)) {
      seen.add(at.turn);const row=this.turn(thread,at.turn)!;
      const anchor=at.entry===null?null:this.db.prepare('SELECT position FROM entries WHERE thread=? AND turn=? AND id=?').get(thread,at.turn,at.entry) as any;
      if(at.entry!==null&&!anchor)throw Error('History cursor expired; reload the conversation');
      const entries=this.db.prepare('SELECT id,position,body FROM entries WHERE thread=? AND turn=? AND position<? ORDER BY position DESC LIMIT ?').all(thread,at.turn,anchor?.position??Number.MAX_SAFE_INTEGER,HISTORY_PAGE_SIZE-count+1) as any[];
      const items:Item[]=[];
      for(const entry of entries){
        if(count>=HISTORY_PAGE_SIZE || count>0&&bytes+Buffer.byteLength(entry.body)>PAGE_BYTES){nextCursor=encode(at);break;}
        items.unshift(JSON.parse(entry.body));count++;bytes+=Buffer.byteLength(entry.body);at={thread,turn:at.turn,entry:entry.id};
      }
      if(items.length)data.unshift({...JSON.parse(row.meta),items,partial:true});
      if(nextCursor)break;
      if(row.previous){at={thread,turn:row.previous,entry:null};if(count>=HISTORY_PAGE_SIZE){nextCursor=encode(at);break;}}
      else if(row.upstream){gap=row;nextCursor=encode(at);break;}
      else at=null;
    }
    return {data,nextCursor,gap};
  }
  async page(thread:string,cursor?:string|null) {
    for(let attempts=0;attempts<4;attempts++){
      const result=this.cachedPage(thread,cursor);
      if(result.data.length||!result.gap)return {data:result.data,nextCursor:result.nextCursor};
      const boundary=result.gap,key=thread+'/'+boundary.id;
      let pending=this.pending.get(key);
      if(!pending){pending=(async()=>{
        const fresh=this.turn(thread,boundary.id);if(!fresh?.upstream)return;
        const page=await this.fetchOlder(thread,fresh.upstream);
        if(!Array.isArray(page.data)||page.nextCursor===fresh.upstream)throw Error('History did not advance');
        const meta=JSON.parse((this.db.prepare('SELECT meta FROM threads WHERE id=?').get(thread) as any).meta);
        const turns=[...page.data].reverse().filter(t=>t.id!==boundary.id);
        if(turns.length)this.ingest({...meta,id:thread,turns},page.nextCursor??null,true);
        this.db.prepare('UPDATE turns SET previous=?,upstream=? WHERE thread=? AND id=?').run(turns.at(-1)?.id||null,turns.length?null:page.nextCursor??null,thread,boundary.id);
      })().finally(()=>this.pending.delete(key));this.pending.set(key,pending);}
      await pending;
    }
    throw Error('History is temporarily unavailable; try again');
  }
  thread(id:string) {
    const row=this.db.prepare('SELECT meta FROM threads WHERE id=?').get(id) as any;
    const page=this.cachedPage(id);
    return {...JSON.parse(row?.meta||'{}'),id,turns:page.data,partial:true,historyCursor:page.nextCursor};
  }
  activity(thread:string,turn:string,group:string,after?:string) {
    const anchor=after?this.db.prepare('SELECT position FROM items WHERE thread=? AND turn=? AND group_id=? AND id=?').get(thread,turn,group,after) as any:null;
    if(after&&!anchor)throw Error('Invalid activity cursor');
    const rows=this.db.prepare('SELECT id,preview FROM items WHERE thread=? AND turn=? AND group_id=? AND position>? ORDER BY position LIMIT 21').all(thread,turn,group,anchor?.position??-1) as any[];
    return {items:rows.slice(0,20).map(r=>JSON.parse(r.preview)),nextCursor:rows.length>20?rows[19].id:null};
  }
  item(thread:string,turn:string,id:string) {
    const row=this.db.prepare('SELECT body FROM items WHERE thread=? AND turn=? AND id=?').get(thread,turn,id) as any;
    if(!row)throw Error('Item is no longer available');
    return JSON.parse(row.body);
  }
}
