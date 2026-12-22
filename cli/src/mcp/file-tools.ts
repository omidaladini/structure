import picomatch from 'picomatch';
import { FileScope, ReadError, MAX_TEXT, MAX_SMALL, decodeText } from './file-scope.js';
import { digest, cursorKey, decodeCursor, encodeCursor, offset, pageRows, shorten } from './file-results.js';
import { fileSchemas, treeQuery, type FileOperation } from './file-schemas.js';
import { gitDiff, gitLog } from './git-read.js';

function matcher(glob:string|undefined){try{return glob?picomatch(glob,{dot:true,nonegate:true}):()=>true;}catch{throw new ReadError('Invalid glob');}}
async function tree(scope:FileScope,raw:any) {
  const args=treeQuery.parse(raw),root=await scope.require(args.path,true);
  const scan=await scope.walk(root,args.depth);const matches=matcher(args.glob);
  const all=scan.entries.filter(e=>e.type==='directory'||matches(e.path));
  const fingerprint=digest(all),key=cursorKey('list_tree',args);
  const start=offset(decodeCursor(args.cursor,key,fingerprint)??0);
  const entries=pageRows(all.map(({stamp,...e})=>e),start,args.page_size);
  const more=start+entries.length<all.length;
  const reasons=[...(more?['pagination']:[]),...(scan.scanLimited?['scan_limit']:[]),...(scan.depthLimited?['depth_limit']:[])];
  return {path:root,entries,next_cursor:more?encodeCursor(key,fingerprint,start+entries.length):null,truncated:reasons.length>0,truncation_reasons:reasons};
}

async function textLines(scope:FileScope,path:string,start?:number,end?:number) {
  const h=await scope.handle(path);const lines:{line_number:number;text:string;text_truncated:boolean}[]=[];
  try{
    const stat=await h.stat();
    if(!stat.isFile()||stat.nlink>1)throw new ReadError('Only regular, singly linked files can be read');
    if(stat.size>MAX_TEXT)throw new ReadError('File exceeds the 64 MiB scan limit; use a smaller log');
    const decoder=new TextDecoder('utf-8',{fatal:true});const buffer=Buffer.alloc(64*1024);
    let position=0,line=1,prefix='',length=0,lastNewline=true;
    const accept=(chunk:string)=>{
      if(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(chunk))throw new ReadError('Binary contents are not exposed');
      for(const piece of chunk.split(/(?<=\n)/)){
        if(!piece)continue;
        const complete=piece.endsWith('\n'),content=complete?piece.slice(0,-1):piece;
        if(start!==undefined&&line>=start&&line<=end!){prefix+=content.slice(0,Math.max(0,4000-prefix.length));length+=content.length;}
        lastNewline=complete;
        if(complete){if(start!==undefined&&line>=start&&line<=end!)lines.push({line_number:line,text:prefix.replace(/\r$/,''),text_truncated:length>4000});line++;prefix='';length=0;}
      }
    };
    while(position<stat.size){const r=await h.read(buffer,0,Math.min(buffer.length,stat.size-position),position);if(!r.bytesRead)break;position+=r.bytesRead;try{accept(decoder.decode(buffer.subarray(0,r.bytesRead),{stream:true}));}catch(e){if(e instanceof ReadError)throw e;throw new ReadError('Binary or non-UTF-8 contents are not exposed');}}
    try{accept(decoder.decode());}catch(e){if(e instanceof ReadError)throw e;throw new ReadError('Binary or non-UTF-8 contents are not exposed');}
    if(!lastNewline&&start!==undefined&&line>=start&&line<=end!)lines.push({line_number:line,text:prefix.replace(/\r$/,''),text_truncated:length>4000});
    const after=await h.stat();
    if(position!==stat.size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs)throw new ReadError('File changed during the read; retry');
    return {lines,total:stat.size===0?0:lastNewline?line-1:line};
  }finally{await scope.release(h);}
}
async function readFile(scope:FileScope,args:any) {
  const path=await scope.require(args.path);const before=await scope.stat(path);
  const key=cursorKey('read_file',args),fingerprint=digest(before);
  const position=decodeCursor(args.cursor,key,fingerprint);
  let start=args.start_line??1,end=args.end_line??100_000_000,total:number;
  if(args.tail_lines!==undefined){const scan=await textLines(scope,path);total=scan.total;start=Math.max(1,total-args.tail_lines+1);end=total;}
  if(position!==null){start=offset(position);if(start<1)throw new ReadError('Invalid line cursor');}
  const scanned=await textLines(scope,path,start,Math.min(end,start+args.page_size-1));total=scanned.total;
  const lines=pageRows(scanned.lines,0,args.page_size),last=lines.at(-1)?.line_number??start-1;
  if(digest(await scope.stat(path))!==fingerprint)throw new ReadError('File changed during the read; retry');
  const more=last<Math.min(end,total),clipped=lines.some(l=>l.text_truncated);
  return {path,size_bytes:before.size_bytes,modified_at:before.modified_at,total_lines:total,lines,next_cursor:more?encodeCursor(key,fingerprint,last+1):null,truncated:more||clipped,truncation_reasons:[...(more?['pagination']:[]),...(clipped?['line_length_limit']:[])]};
}
async function search(scope:FileScope,args:any) {
  const root=await scope.require(args.path),scan=await scope.walk(root,32),matches=matcher(args.glob);
  const files=scan.entries.filter(e=>e.type==='file'&&matches(e.path));
  const fingerprint=digest(files),key=cursorKey('search_files',args),position=decodeCursor(args.cursor,key,fingerprint)??[0,1];
  if(!Array.isArray(position)||position.length!==2)throw new ReadError('Invalid search cursor');
  let index=offset(position[0]),firstLine=offset(position[1]),bytes=0;
  if(firstLine<1)throw new ReadError('Invalid search cursor');
  let test:(line:string)=>boolean;
  try{const expression=args.regex?new RegExp(args.query,'u'):null;test=line=>expression?expression.test(line):line.includes(args.query);}catch{throw new ReadError('Invalid regular expression');}
  const results:any[]=[];let next:any=null,skippedBinary=0,skippedLarge=0,skippedUnreadable=0;
  let output=0,scanBudget=false;
  outer:for(;index<files.length;index++,firstLine=1){
    const file=files[index];
    if(file.size_bytes>MAX_SMALL){skippedLarge++;continue;}
    if(bytes+file.size_bytes>16*1024*1024){next=[index,firstLine];scanBudget=true;break;}
    bytes+=file.size_bytes;
    let text:string;try{text=decodeText(await scope.bytes(file.path));}catch(e){if(e instanceof ReadError&&/Binary/.test(e.message))skippedBinary++;else skippedUnreadable++;continue;}
    const lines=text.split('\n');if(lines.at(-1)==='')lines.pop();
    for(let i=firstLine-1;i<lines.length;i++)if(test(lines[i])){
      const item={path:file.path,line_number:i+1,...shorten(lines[i].replace(/\r$/,'')),
        ...(args.context_lines?{context:lines.slice(Math.max(0,i-args.context_lines),i+args.context_lines+1).map((text,line)=>({line_number:Math.max(0,i-args.context_lines)+line+1,...shorten(text.replace(/\r$/,''),500)}))}:{})};
      const size=Buffer.byteLength(JSON.stringify(item));
      if(results.length>=args.page_size||(results.length&&output+size>48_000)){next=[index,i+1];break outer;}
      results.push(item);output+=size;
    }
  }
  const after=await scope.walk(root,32);
  if(digest(after.entries.filter(e=>e.type==='file'&&matches(e.path)))!==fingerprint)throw new ReadError('Workspace changed during search; retry');
  const clipped=results.some(r=>r.text_truncated||r.context?.some((c:any)=>c.text_truncated));
  const reasons=[...(next?['pagination']:[]),...(scan.scanLimited||scanBudget?['scan_limit']:[]),...(scan.depthLimited?['depth_limit']:[]),...(skippedLarge?['file_size_limit']:[]),...(skippedUnreadable?['unreadable_files']:[]),...(clipped?['line_length_limit']:[])];
  return {path:root,matches:results,skipped:{binary:skippedBinary,large:skippedLarge,unreadable:skippedUnreadable},next_cursor:next?encodeCursor(key,fingerprint,next):null,truncated:reasons.length>0,truncation_reasons:reasons};
}
export async function observeFiles(root:string,op:FileOperation,input:unknown):Promise<unknown> {
  const parsed=fileSchemas[op].safeParse(input);if(!parsed.success)throw new ReadError('Invalid file tool parameters');
  const args:any=parsed.data;const scope=await new FileScope(root).init();
  try{
    switch(op){
      case 'list_tree':return args.requests?{results:await Promise.all(args.requests.map(async(q:any)=>{try{return await tree(scope,q);}catch(e){return {error:e instanceof ReadError?e.message:'Path unavailable'};}}))}:await tree(scope,args);
      case 'read_file':return await readFile(scope,args);
      case 'search_files':return await search(scope,args);
      case 'git_log':return await gitLog(scope,args);
      case 'git_diff':return await gitDiff(scope,args);
    }
  }finally{await scope.close();}
}
