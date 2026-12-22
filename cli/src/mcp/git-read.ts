import git from 'isomorphic-git';
import { createTwoFilesPatch } from 'diff';
import ignore from 'ignore';
import picomatch from 'picomatch';
import { posix } from 'node:path';
import { FileScope, ReadError, relativePath, denied, decodeText, MAX_SMALL, MAX_TEXT, MAX_SCAN } from './file-scope.js';
import { digest, cursorKey, decodeCursor, encodeCursor, offset, shorten } from './file-results.js';

// Pack files contain many objects; their storage limit is independent of exposed text.
const MAX_GIT_PACK_BYTES = 512 * 1024 * 1024;

type Repo = Awaited<ReturnType<typeof repository>>;
type Blob = {oid:string;mode:string};
async function repository(scope:FileScope,raw:string) {
  const dir=await scope.require(raw,true);
  let gitdir=posix.join(dir,'.git');
  const entry=await scope.stat(gitdir);
  if(entry.type==='file'){
    const line=decodeText(await scope.bytes(gitdir,4096)).trim();
    if(!line.startsWith('gitdir: '))throw new ReadError('Invalid repository metadata');
    const target=line.slice(8);
    // Internal submodules/worktrees may reference metadata elsewhere in the same project.
    const absolute=posix.resolve(scope.rootPath,dir,target);
    if(!absolute.startsWith(scope.rootPath+'/'))throw new ReadError('Repository metadata outside the project is not accessible');
    gitdir=relativePath(absolute.slice(scope.rootPath.length+1));
  }else if(entry.type!=='directory')throw new ReadError('Repository metadata must not be a symlink');
  if(await scope.exists(posix.join(gitdir,'commondir')))throw new ReadError('Linked worktree history is not supported; select its primary repository inside the project');
  const absolute=posix.join(scope.rootPath,gitdir);
  const relative=(path:string)=>{
    if(path!==absolute&&!path.startsWith(absolute+'/'))throw new ReadError('Git metadata access outside this repository is denied');
    return relativePath(path.slice(scope.rootPath.length+1));
  };
  const stat=async(path:string)=>{const h=await scope.handle(relative(path));try{return await h.stat();}finally{await scope.release(h);}};
  // The Git library receives a confined, read-only filesystem, with inert config.
  // No git executable, shell, hooks, aliases, external diffs or textconv are used.
  let remainingPackBytes=MAX_GIT_PACK_BYTES;
  const metadata=async(path:string,rel:string)=>{
    if(path===absolute+'/config')return Buffer.from('[core]\nrepositoryformatversion = 0\nbare = false\n');
    if(!/^objects\/pack\/pack-[0-9a-f]{40}\.pack$/.test(path.slice(absolute.length+1)))return scope.bytes(rel,MAX_TEXT);
    const entry=await scope.stat(rel);
    if(entry.size_bytes>remainingPackBytes)throw new ReadError('Git pack data exceeds the 512 MiB inspection budget');
    remainingPackBytes-=entry.size_bytes;
    return scope.bytes(rel,entry.size_bytes);
  };
  const fs={promises:{
    readFile:async(path:string,options:any)=>{
      const rel=relative(path);
      const bytes=await metadata(path,rel);
      const encoding=typeof options==='string'?options:options?.encoding;
      return encoding?bytes.toString(encoding):bytes;
    },readdir:async(path:string)=>scope.names(relative(path)),stat,lstat:stat,
    readlink:async()=>{throw new ReadError('Git metadata symlinks are not allowed');},
    symlink:async()=>{throw new ReadError('Read-only Git access');},
    writeFile:async()=>{throw new ReadError('Read-only Git access');},mkdir:async()=>{throw new ReadError('Read-only Git access');},unlink:async()=>{throw new ReadError('Read-only Git access');},rmdir:async()=>{throw new ReadError('Read-only Git access');},
  }};
  const options={fs,dir:posix.join(scope.rootPath,dir),gitdir:absolute,cache:{}};
  return {dir,options};
}
async function resolve(repo:Repo,ref:string) {
  try {return /^[0-9a-f]{4,40}$/.test(ref)?await git.expandOid({...repo.options,oid:ref}):await git.resolveRef({...repo.options,ref});}
  catch (cause) {throw new ReadError('Git revision is unavailable; use HEAD, a local ref or a commit hash',{cause});}
}
async function blob(repo:Repo,oid:string,max=MAX_SMALL) {
  const result=await git.readBlob({...repo.options,oid});
  if(result.blob.byteLength>max)throw new ReadError('Git blob exceeds the read size limit');
  return decodeText(result.blob);
}
async function tree(repo:Repo,oid:string) {
  const files=new Map<string,Blob>();let count=0;
  const visit=async(id:string,prefix:string,depth:number)=>{
    if(depth>32)throw new ReadError('Git tree exceeds the depth limit; inspect a smaller repository');
    const {tree}=await git.readTree({...repo.options,oid:id});
    for(const entry of tree){
      if(++count>MAX_SCAN)throw new ReadError('Git tree exceeds the entry limit; inspect a smaller repository');
      const path=relativePath(posix.join(prefix,entry.path));
      if(denied(path))continue;
      if(entry.type==='tree')await visit(entry.oid,path,depth+1);
      else if(entry.type==='blob'&&['100644','100755'].includes(entry.mode))files.set(path,{oid:entry.oid,mode:entry.mode});
    }
  };
  await visit(oid,'',0);return files;
}
async function historicalRules(repo:Repo,files:Map<string,Blob>) {
  const rules=new Map<string,ReturnType<typeof ignore>>();
  for(const [path,file] of files)if(['.gitignore','.mcpignore'].includes(posix.basename(path))){
    const dir=posix.dirname(path);const rule=rules.get(dir)??ignore();
    rule.add(await blob(repo,file.oid,128*1024));rules.set(dir,rule);
  }
  return (path:string)=>{
    const parts=path.split('/');const applied:{base:string;rule:ReturnType<typeof ignore>}[]=[];
    for(let i=0;i<parts.length;i++){
      const base=parts.slice(0,i).join('/')||'.',rule=rules.get(base);if(rule)applied.push({base,rule});
      const candidate=parts.slice(0,i+1).join('/')+(i<parts.length-1?'/':'');let ignored=false;
      for(const rule of applied){const test=rule.rule.test(rule.base==='.'?candidate:candidate.slice(rule.base.length+1));if(test.ignored)ignored=true;else if(test.unignored)ignored=false;}
      if(ignored)return false;
    }
    return true;
  };
}
export async function gitLog(scope:FileScope,args:any) {
  const repo=await repository(scope,args.repo_path),head=await resolve(repo,args.ref),since=args.since?await resolve(repo,args.since):null;
  const key=cursorKey('git_log',args),fingerprint=digest({head,since});
  let id=decodeCursor(args.cursor,key,fingerprint)??head;
  if(typeof id!=='string'||!/^[0-9a-f]{40}$/.test(id))throw new ReadError('Invalid Git cursor');
  // Cursor IDs must be on the selected first-parent chain, not arbitrary objects.
  let ancestor=head,visited=0;
  while(ancestor!==id&&ancestor!==since){if(++visited>5000)throw new ReadError('History cursor exceeds the traversal limit; select a closer ref');const c=await git.readCommit({...repo.options,oid:ancestor});ancestor=c.commit.parent[0]??'';if(!ancestor)break;}
  if(ancestor!==id)throw new ReadError('History cursor is outside the selected history');
  const commits:any[]=[];let bytes=0;
  while(id&&id!==since&&commits.length<args.page_size){
    const {commit}=await git.readCommit({...repo.options,oid:id});
    const row={hash:id,parents:commit.parent,author:commit.author.name.slice(0,200),date:new Date(commit.author.timestamp*1000).toISOString(),message:commit.message.slice(0,2000),message_truncated:commit.message.length>2000};
    const size=Buffer.byteLength(JSON.stringify(row));if(commits.length&&bytes+size>48_000)break;
    commits.push(row);bytes+=size;id=commit.parent[0]??'';
  }
  const more=!!id&&id!==since;
  return {repo_path:repo.dir,head,history:'first-parent',commits,since_reached:since?id===since:null,next_cursor:more?encodeCursor(key,fingerprint,id):null,truncated:more||commits.some(c=>c.message_truncated),truncation_reasons:[...(more?['pagination']:[]),...(commits.some(c=>c.message_truncated)?['message_length_limit']:[])]};
}
export async function gitDiff(scope:FileScope,args:any) {
  const repo=await repository(scope,args.repo_path),base=await resolve(repo,args.base),target=args.target?await resolve(repo,args.target):null;
  const old=await tree(repo,base),newTree=target?await tree(repo,target):null;
  const oldAllowed=await historicalRules(repo,old),newAllowed=newTree?await historicalRules(repo,newTree):()=>true;
  const working=target?null:await scope.walk(repo.dir,32,true);
  if(working?.scanLimited||working?.depthLimited)throw new ReadError('Working tree exceeds the scan limit; inspect a smaller repository');
  const current=new Map((working?.entries??[]).filter(e=>e.type==='file').map(e=>[posix.relative(repo.dir,e.path),e]));
  const all=[...new Set([...old.keys(),...(newTree??current).keys()])].sort();
  const filter=relativePath(args.path);const matches=args.glob?picomatch(args.glob,{dot:true,nonegate:true}):()=>true;
  const files:string[]=[];
  for(const file of all){const path=posix.join(repo.dir,file);if((filter==='.'||path===filter||path.startsWith(filter+'/'))&&matches(path)&&await scope.allowed(path)&&oldAllowed(file)&&newAllowed(file))files.push(file);}
  const key=cursorKey('git_diff',args),fingerprint=digest({base,target,files,current:[...current]});
  const position=decodeCursor(args.cursor,key,fingerprint)??[0,0];
  if(!Array.isArray(position)||position.length!==2)throw new ReadError('Invalid diff cursor');
  let index=offset(position[0]),patchLine=offset(position[1]),bytes=0;
  const changes:any[]=[];let next:any=null,clipped=false;
  for(;index<files.length;index++,patchLine=0){
    const file=files[index],before=old.get(file),after=newTree?.get(file),live=current.get(file),path=posix.join(repo.dir,file);
    if(newTree&&before?.oid===after?.oid&&before?.mode===after?.mode)continue;
    let left='',right='';let omitted:string|undefined;
    const mode=newTree?after?.mode:live?((Number(live.stamp.split(':').at(-1))&0o111)?'100755':'100644'):undefined;
    try{
      if(!newTree&&live){
        const bytes=await scope.bytes(path);
        if(before&&before.mode===mode&&(await git.hashBlob({object:bytes})).oid===before.oid)continue;
        right=decodeText(bytes);
      }else if(after)right=await blob(repo,after.oid);
      left=before?await blob(repo,before.oid):'';
    }
    catch(e){if(e instanceof ReadError)omitted=/Binary/.test(e.message)?'binary':'read_limit';else throw e;}
    if(!omitted&&left===right&&before&&mode&&before.mode===mode)continue;
    if(changes.length>=args.page_size||bytes>32_000){next=[index,patchLine];break;}
    const status=!before?'added':!(newTree?after:live)?'deleted':'modified';
    if(omitted){changes.push({path,status,omitted});continue;}
    const patch=createTwoFilesPatch(path,path,left,right,'base','target',{context:args.context_lines});
    const lines=patch.split('\n');let output='';const from=patchLine;
    for(;patchLine<lines.length;patchLine++){
      const value=shorten(lines[patchLine],4000);const size=Buffer.byteLength(value.text)+1;
      if(output&&bytes+size>40_000)break;
      output+=value.text+(value.text_truncated?' [line truncated]':'')+'\n';bytes+=size;clipped ||= value.text_truncated;
    }
    changes.push({path,status,old_mode:before?.mode??null,new_mode:mode??null,patch:output,patch_start_line:from+1,patch_truncated:patchLine<lines.length});
    if(patchLine<lines.length){next=[index,patchLine];break;}
  }
  if(working){const after=await scope.walk(repo.dir,32,true);const entries=after.entries.filter(e=>e.type==='file').map(e=>[posix.relative(repo.dir,e.path),e]);if(digest(entries)!==digest([...current]))throw new ReadError('Workspace changed during diff; retry');}
  const omissions=changes.some(c=>c.omitted),reasons=[...(next?['pagination']:[]),...(omissions?['omitted_contents']:[]),...(clipped?['line_length_limit']:[])];
  return {repo_path:repo.dir,base_commit:base,target_commit:target,target:target?'commit':'working_tree',changes,next_cursor:next?encodeCursor(key,fingerprint,next):null,truncated:reasons.length>0,truncation_reasons:reasons};
}
