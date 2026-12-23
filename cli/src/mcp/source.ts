import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { findDocker, dockerEnv } from '../docker.js';
import { workspaceAttachUser } from '../commands/workspace.js';
import { fileWorkerProgram } from './file-runner.js';
import { isFileOperation, type FileOperation } from './file-schemas.js';
import { DNS_LABEL } from '../tunnel/config.js';

import type { MailOperation } from './mailbox.js';

const exec = promisify(execFile);
export type ReadOperation = 'status' | 'mailbox' | 'conversation' | 'activity' | FileOperation;
export interface ReadArgs { limit?:number; before?:string; thread_id?:string; [key:string]:unknown }
// Fixed program: callers cannot supply a path, shell command, or mailbox operation.
export const readerScript = String.raw`
const fs = require('node:fs');
const http = require('node:http');
const input = JSON.parse(process.argv[1]);
function request(socket, path, body, token) {
  return new Promise((resolve,reject) => {
    const data = body && JSON.stringify(body);
    const req = http.request({socketPath:socket,path,method:data?'POST':'GET',headers:data?{
      authorization:'Bearer '+token,'content-type':'application/json','content-length':Buffer.byteLength(data)
    }:{}}, res => {
      let text='';
      res.on('data', chunk => { text+=chunk; if(text.length>64000000)res.destroy(new Error('Response too large')); });
      res.on('error',reject);
      res.on('end',()=>{try{if(res.statusCode!==200)throw Error('Unavailable');resolve(JSON.parse(text));}catch(e){reject(e);}});
    });
    req.setTimeout(5000,()=>req.destroy(new Error('Timeout')));
    req.on('error',reject);req.end(data);
  });
}
(async()=>{
  let result;
  if(input.op==='status'||input.op==='mailbox') {
    const env=JSON.parse(fs.readFileSync('/tmp/structure-runtime.json','utf8')).env;
    const ctx=JSON.parse(fs.readFileSync(env.STRUCTURE_MAIL_MONITOR,'utf8'));
    result=await request(ctx.socket,'/rpc',{op:input.op==='status'?'list_agents':'history',args:input.op==='status'?{}:input.args},ctx.token);
  } else if(input.op==='conversation'||input.op==='activity') {
    result=await request('/tmp/structure-codex-engine.sock','/state');
  } else throw Error('Unsupported operation');
  if(input.op==='conversation'||input.op==='activity') {
    const fields=(value,keys)=>Object.fromEntries(keys.filter(k=>value[k]!==undefined).map(k=>[k,value[k]]));
    const limit=input.args.limit||20;
    const selected=input.args.thread_id||result.mainId;
    result={ready:result.ready,mainId:result.mainId,
      trace:input.op==='activity'?{
        agents:(result.trace?.agents||[]).slice(-200).map(a=>fields(a,['id','parentId','name','status'])),
        spans:(result.trace?.spans||[]).filter(s=>s.category!=='reasoning'&&s.kind!=='reasoning').slice(-limit).map(s=>fields(s,['id','agentId','turnId','category','kind','label','start','end','status','durationMs']))
      }:undefined,
      threads:input.op==='conversation'?(result.threads||[]).map(t=>({...fields(t,['id','parentThreadId','name','agentNickname','model']),
        turns:t.id===selected?(t.turns||[]).slice(-limit).map(turn=>({id:turn.id,status:turn.status,items:(turn.items||[]).filter(i=>['userMessage','agentMessage','commandExecution','fileChange'].includes(i.type)).slice(-100).map(i=>fields(i,['type','content','text','command','exitCode','changes']))})):[]
      })):[]};
  }
  process.stdout.write(JSON.stringify(result));
})().catch(()=>{process.stderr.write('Workspace observation unavailable');process.exitCode=1;});
`;

export function projectResult(op:ReadOperation, data:any, args:ReadArgs = {}):unknown {
  let remaining=100_000;
  const text=(value:unknown,max=8000)=>{
    if(typeof value!=='string')return undefined;
    const count=Math.min(max,remaining);remaining-=Math.min(value.length,count);
    return value.slice(0,count)+(value.length>count?'\n[truncated]':'');
  };
  const pick=(value:any,keys:string[])=>Object.fromEntries(keys.filter(k=>value?.[k]===null||['string','number','boolean'].includes(typeof value?.[k])).map(k=>[k,typeof value[k]==='string'?text(value[k]):value[k]]));
  const limit=args.limit??20;
  if(op==='status')return {agents:(Array.isArray(data)?data:[]).slice(0,200).map(a=>pick(a,['id','label','harness','status','pending']))};
  if(op==='mailbox') {
    const rows=(Array.isArray(data)?data:[]).slice(0,limit);
    return {messages:rows.map(a=>pick(a,['ordinal','id','sender','recipient','body','created_at','reply_to','ack_at','forwarded_from'])),next_before:rows.at(-1)?.ordinal??null};
  }
  if(op==='activity')return {source:'codex',ready:data.ready===true,agents:(data.trace?.agents??[]).slice(-200).map((a:any)=>pick(a,['id','parentId','name','status'])),
    activity:(data.trace?.spans??[]).filter((a:any)=>a.category!=='reasoning'&&a.kind!=='reasoning').slice(-limit).map((a:any)=>pick(a,['id','agentId','turnId','category','kind','label','start','end','status','durationMs']))};
  const threads=data.threads??[];
  const id=args.thread_id??data.mainId;
  const thread=threads.find((t:any)=>t.id===id);
  if(args.thread_id&&!thread)throw new Error('Thread is not part of this active project session');
  return {source:'codex',ready:data.ready===true,coverage:'Recent cached turns of the active session; older unloaded turns and other harness transcripts are not included.',
    threads:threads.slice(0,200).map((t:any)=>pick(t,['id','parentThreadId','name','agentNickname','model'])),thread_id:thread?.id??null,
    turns:(thread?.turns??[]).slice(-limit).map((turn:any)=>({id:turn.id,status:turn.status,items:(turn.items??[]).flatMap((item:any)=>{
      if(item.type==='userMessage')return [{role:'user',text:text((item.content??[]).filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('\n'))}];
      if(item.type==='agentMessage')return [{role:'assistant',text:text(item.text)}];
      if(item.type==='commandExecution')return [{type:'command',command:text(item.command,2000),exit_code:item.exitCode}];
      if(item.type==='fileChange')return [{type:'file_change',paths:(item.changes??[]).slice(0,50).map((c:any)=>text(c.path,500))}];
      return [];
    }).slice(-100)}))};
}

// Docker Desktop can report the original system alias instead of the
// canonical path. Keep ownership checks exact for every other mount.
export function matchesProjectRoot(source: string, root: string, platform = process.platform) {
  return source === root || (platform === 'darwin' && /^\/(tmp|var)\//.test(source) && '/private' + source === root);
}

export class WorkspaceSource {
  constructor(private appsDir:string) {}
  private async docker(args:string[]) {
    const binary=await findDocker();
    try { return (await exec(binary,args,{env:dockerEnv(binary),timeout:10000,maxBuffer:65_000_000,encoding:'utf8'})).stdout; }
    catch { throw new Error('Workspace is offline or its observation service is unavailable'); }
  }
  async inspect(name:string) {
    if(!DNS_LABEL.test(name)||name.length>59)throw new Error('Invalid project name');
    const info=JSON.parse(await this.docker(['inspect',`structure-${name}`]))[0];
    const root=await realpath(join(this.appsDir,name));
    if(!info?.State?.Running || info.Config?.Labels?.['structure.runtime']!=='web-v1' ||
      !info.Mounts?.some((m:any)=>m.Type==='bind'&&matchesProjectRoot(m.Source,root)&&m.Destination===`/app/apps/${name}`))throw new Error('Workspace is offline or does not belong to this project');
    return info;
  }
  async live():Promise<string[]> {
    const names=(await readdir(this.appsDir,{withFileTypes:true})).filter(d=>d.isDirectory()&&DNS_LABEL.test(d.name)&&d.name.length<=59).map(d=>d.name);
    const running=new Set((await this.docker(['ps','--filter','label=structure.runtime=web-v1','--format','{{.Names}}'])).trim().split('\n'));
    const live=[];
    for(const name of names.sort())if(running.has(`structure-${name}`)){try{await this.inspect(name);live.push(name);}catch{}}
    return live;
  }
  async mail(name: string, op: MailOperation, args: unknown): Promise<unknown> {
    const info = await this.inspect(name);
    const binary = await findDocker();
    const command = ['exec', '-i', '--user', workspaceAttachUser(info.Config?.Env), info.Id,
      'node', '/usr/local/lib/structure/mail/dist/external.mjs'];
    const result = await new Promise<string>((resolve, reject) => {
      const child = execFile(binary, command, {
        env: dockerEnv(binary), timeout: 18000, maxBuffer: 1_000_000, encoding: 'utf8',
      }, (error, stdout) => {
        if (error) reject(new Error('Mailbox bridge unavailable. Check workspace status and rebuild older workspace images. Retry sends with the same idempotency_key.'));
        else resolve(stdout);
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify({ op, args }));
    });
    const response = JSON.parse(result);
    if (!response.ok) throw new Error(response.error || 'Mailbox operation failed');
    return response.data;
  }

  async read(name:string, op:ReadOperation, args:ReadArgs={}):Promise<unknown> {
    const info=await this.inspect(name);
    if(isFileOperation(op)) {
      const program=await fileWorkerProgram();
      const binary=await findDocker();
      const result=await new Promise<string>((resolve,reject)=>{
        const child=execFile(binary,['exec','-i','--user',workspaceAttachUser(info.Config?.Env),info.Id,'node','-',JSON.stringify({root:`/app/apps/${name}`,op,args})],
          {env:dockerEnv(binary),timeout:20000,maxBuffer:600_000,encoding:'utf8'},(error,stdout)=>error?reject(new Error('Project file reader is unavailable')):resolve(stdout));
        child.stdin?.on('error',()=>{});child.stdin?.end(program);
      });
      const response=JSON.parse(result);
      if(!response.ok)throw new Error(response.error);
      return response.data;
    }
    // Use the inspected immutable container ID, so a replacement cannot race this read.
    const value=await this.docker(['exec','--user',workspaceAttachUser(info.Config?.Env),info.Id,'node','-e',readerScript,JSON.stringify({op,args})]);
    return projectResult(op,JSON.parse(value),args);
  }
}
