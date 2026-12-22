import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DNS_LABEL } from '../tunnel/config.js';

export interface ProjectAccess { hostname:string; accessId:string; audience:string; emails:string[]; enabled:boolean }
export interface McpConfig { version:1; domain:string; accountId:string; teamName:string; projects:Record<string,ProjectAccess> }
export function mcpHostname(app:string, domain:string) {
  if (!DNS_LABEL.test(app) || app.length > 59) throw new Error('MCP project names must be lowercase DNS labels of at most 59 characters');
  return `${app}-mcp.${domain}`;
}
export function parseMcpConfig(value:any):McpConfig {
  if (value?.version!==1 || typeof value.domain!=='string' || value.domain.length>240 || value.domain.split('.').some((s:string)=>!DNS_LABEL.test(s)) ||
      typeof value.accountId!=='string' || !value.accountId || !/^[a-z0-9-]+$/.test(value.teamName || '') ||
      !value.projects || typeof value.projects!=='object' || Array.isArray(value.projects)) throw new Error('Invalid MCP configuration');
  for(const [name, raw] of Object.entries(value.projects)) {
    const p=raw as ProjectAccess;
    if(p?.hostname!==mcpHostname(name,value.domain) || typeof p.accessId!=='string' || !p.accessId || typeof p.audience!=='string' || !p.audience ||
       typeof p.enabled!=='boolean' || !Array.isArray(p.emails) || !p.emails.length || p.emails.some(e=>typeof e!=='string'|| !/^[^\s@,*]+@[^\s@,*]+\.[^\s@,*]+$/.test(e))) throw new Error('Invalid MCP project configuration');
  }
  return value;
}
export async function readMcpConfig(file:string):Promise<McpConfig|null> {
  try { return parseMcpConfig(JSON.parse(await readFile(file,'utf8'))); }
  catch(e:any) { if(e.code==='ENOENT') return null; throw e; }
}
export async function writeMcpConfig(file:string, config:McpConfig) {
  parseMcpConfig(config);
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  const temp=file+'.'+randomUUID();
  try { await writeFile(temp,JSON.stringify(config,null,2)+'\n',{mode:0o600});await rename(temp,file); }
  finally {await rm(temp,{force:true});}
}

export function validateTunnel(config:McpConfig|null, state:{domain:string;accountId:string;teamName:string;audience?:string}) {
  if(!config)return;
  if(config.domain!==state.domain||config.accountId!==state.accountId||config.teamName!==state.teamName)throw new Error('MCP configuration belongs to another tunnel');
  const audiences=new Set([state.audience]);
  for(const p of Object.values(config.projects)) {
    if(audiences.has(p.audience))throw new Error('MCP projects must have distinct Access audiences');
    audiences.add(p.audience);
  }
}
