import { constants } from 'node:fs';
import { open, readdir, lstat, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import ignore, { type Ignore } from 'ignore';

export class ReadError extends Error {}
export const MAX_SCAN = 20_000;
export const MAX_TEXT = 64 * 1024 * 1024;
export const MAX_SMALL = 2 * 1024 * 1024;
export function relativePath(value:string):string {
  if(value.startsWith('/')||value.includes('\\')||/[\x00-\x1f\x7f]/.test(value)||value.split('/').includes('..'))throw new ReadError('Use a relative path inside the project; parent traversal is not allowed');
  return posix.normalize(value||'.').replace(/\/$/,'')||'.';
}
export function denied(path:string):boolean {
  return path.split('/').some(n=>['.git','.ssh','.aws','.gnupg','.codex','.claude','.opencode','node_modules','.netrc','.npmrc'].includes(n)||/^\.env(?:\.|$)/i.test(n)||/^(?:secrets?|credentials)(?:\.(?:json|ya?ml|toml|ini)|$)/i.test(n)||/^(?:id_rsa|id_ed25519)(?:\.|$)/.test(n)||/\.(?:pem|key|p12|pfx)$/i.test(n));
}
const absent=(e:any)=>e?.code==='ENOENT'||e?.code==='ENOTDIR';
export interface Entry { path:string; type:'directory'|'file'|'symlink'|'special'; size_bytes:number; modified_at:string; stamp:string }

// Runs inside the Linux workspace container. Descriptor-relative traversal pins
// each directory and rejects symlinks at every step, including during renames.
export class FileScope {
  private root!:FileHandle;
  private rules=new Map<string,Promise<Ignore>>();
  private handles=new Set<FileHandle>();
  constructor(readonly rootPath:string) {}
  async init(){this.root=await open(this.rootPath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);return this;}
  async close(){await Promise.allSettled([...this.handles].map(h=>h.close()));await this.root.close();}
  private fdPath(handle:FileHandle,name=''){return `/proc/self/fd/${handle.fd}${name?'/'+name:''}`;}
  async handle(path:string,directory=false):Promise<FileHandle> {
    path=relativePath(path);
    let parent=this.root;
    try {
      const parts=path==='.'?[]:path.split('/');
      for(let i=0;i<parts.length;i++) {
        const next=await open(this.fdPath(parent,parts[i]),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|((i<parts.length-1||directory)?constants.O_DIRECTORY:0));
        if(parent!==this.root){this.handles.delete(parent);await parent.close();}
        parent=next;this.handles.add(next);
      }
      if(parent===this.root){parent=await open(this.fdPath(this.root),constants.O_RDONLY|constants.O_DIRECTORY);this.handles.add(parent);}
      return parent;
    } catch(e) {if(parent!==this.root){this.handles.delete(parent);await parent.close();}throw e;}
  }
  async release(h:FileHandle){this.handles.delete(h);await h.close();}
  async stat(path:string):Promise<Entry> {
    path=relativePath(path);
    const parent=await this.handle(posix.dirname(path),true);
    try {
      const s=path==='.'?await parent.stat():await lstat(this.fdPath(parent,posix.basename(path)));
      return {path,type:s.isDirectory()?'directory':s.isSymbolicLink()?'symlink':s.isFile()?'file':'special',size_bytes:s.size,modified_at:s.mtime.toISOString(),stamp:`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`};
    } finally {await this.release(parent);}
  }
  async names(path:string){const h=await this.handle(path,true);try{return (await readdir(this.fdPath(h))).sort();}finally{await this.release(h);}}
  async bytes(path:string,max=MAX_SMALL):Promise<Buffer> {
    const h=await this.handle(path);
    try {
      const s=await h.stat();
      if(!s.isFile()||s.nlink>1)throw new ReadError('Only regular, singly linked files can be read');
      if(s.size>max)throw new ReadError('File exceeds the read size limit');
      const data=Buffer.alloc(s.size+1);let length=0;
      while(length<data.length){const r=await h.read(data,length,data.length-length,length);if(!r.bytesRead)break;length+=r.bytesRead;}
      const after=await h.stat();
      if(length!==s.size||after.mtimeMs!==s.mtimeMs||after.ctimeMs!==s.ctimeMs)throw new ReadError('File changed during the read; retry');
      return data.subarray(0,length);
    } finally {await this.release(h);}
  }
  private rule(dir:string):Promise<Ignore> {
    if(!this.rules.has(dir))this.rules.set(dir,(async()=>{
      const matcher=ignore();
      for(const filename of ['.gitignore','.mcpignore']) {
        try{matcher.add(decodeText(await this.bytes(posix.join(dir,filename),128*1024)));}
        catch(e){if(!absent(e))throw new ReadError('Cannot safely read ignore rules; access is denied');}
      }
      return matcher;
    })());
    return this.rules.get(dir)!;
  }
  async allowed(path:string,directory=false):Promise<boolean> {
    path=relativePath(path);if(path==='.')return true;if(denied(path))return false;
    const parts=path.split('/');const rules:{base:string;rule:Ignore}[]=[];
    for(let i=0;i<parts.length;i++){
      const base=parts.slice(0,i).join('/')||'.';rules.push({base,rule:await this.rule(base)});
      const candidate=parts.slice(0,i+1).join('/')+((i<parts.length-1||directory)?'/':'');
      let excluded=false;
      for(const r of rules){const rel=r.base==='.'?candidate:candidate.slice(r.base.length+1);const test=r.rule.test(rel);if(test.ignored)excluded=true;else if(test.unignored)excluded=false;}
      if(excluded)return false;
    }
    return true;
  }
  async require(path:string,directory=false){path=relativePath(path);if(!await this.allowed(path,directory))throw new ReadError('Path is excluded by ignore rules or the sensitive-file policy');return path;}
  async walk(path:string,depth:number,stopAtRepositories=false) {
    path=await this.require(path,true);const entries:Entry[]=[];let scanned=0,scanLimited=false,depthLimited=false;
    const visit=async(dir:string,level:number)=>{
      const names=await this.names(dir);
      for(const name of names){
        if(++scanned>MAX_SCAN){scanLimited=true;return;}
        const child=posix.join(dir,name);let entry:Entry;
        try{entry=await this.stat(child);}catch(e){if(absent(e))continue;throw e;}
        if(!await this.allowed(child,entry.type==='directory'))continue;
        entries.push(entry);
        if(entry.type==='directory'){
          if(stopAtRepositories&&await this.exists(posix.join(child,'.git')))continue;
          if(level<depth)await visit(child,level+1);else depthLimited=true;
          if(scanLimited)return;
        }
      }
    };
    const base=await this.stat(path);
    if(base.type==='directory')await visit(path,1);else if(base.type==='file')entries.push(base);else throw new ReadError('Path must be a regular file or directory');
    return {entries,scanLimited,depthLimited};
  }
  async exists(path:string){try{await this.stat(path);return true;}catch(e){if(absent(e))return false;throw e;}}
}
export function decodeText(bytes:Uint8Array):string {
  if(bytes.includes(0))throw new ReadError('Binary contents are not exposed');
  let value:string;try{value=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new ReadError('Binary or non-UTF-8 contents are not exposed');}
  if(/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(value))throw new ReadError('Binary contents are not exposed');
  return value;
}
