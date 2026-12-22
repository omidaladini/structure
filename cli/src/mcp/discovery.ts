import { dirname } from 'node:path';
import { readMode } from './access.js';
import { readdir } from 'node:fs/promises';
import { readMcpConfig, writeMcpConfig, validateTunnel, type McpConfig } from './config.js';
import { enableMcpProject, knownMcpApp } from './cloudflare.js';
import { dnsChanges, inspectCloudflare, namespaceApps, type CloudflareAPI, type TunnelState } from '../tunnel/cloudflare.js';
import type { TunnelConfig } from '../tunnel/config.js';
import type { WorkspaceSource } from './source.js';

export function projectDiscovery(api:CloudflareAPI, settings:TunnelConfig, state:TunnelState, appsDir:string, file:string, source:Pick<WorkspaceSource,'live'>) {
  const announced=new Set<string>();
  return async()=>{
    const live=await source.live();
    const config:McpConfig=await readMcpConfig(file)??{version:1,domain:state.domain,accountId:state.accountId,teamName:state.teamName,projects:{}};
    validateTunnel(config,state);
    const entries=new Set((await readdir(appsDir,{withFileTypes:true})).map(d=>d.name));
    const missing=live.filter(name=>!Object.hasOwn(config.projects,name)||!config.projects[name].enabled);
    for(const name of live)if(entries.has(name+'-mcp'))throw new Error(`MCP hostname for ${name} conflicts with the project ${name}-mcp`);
    if(missing.length) {
      const inventory=await inspectCloudflare(api,settings);
      if(namespaceApps(settings,inventory.apps).some(a=>a.id!==state.accessId&&!knownMcpApp(a,config)))throw new Error('An unmanaged Access application overlaps this tunnel');
      if(dnsChanges(settings,inventory.records,state.tunnelId,false).length)throw new Error('Tunnel DNS changed; run structure tunnel setup before adding MCP projects');
      for(const name of missing) {
        await enableMcpProject(api,name,config,settings,inventory,c=>writeMcpConfig(file,c));
        validateTunnel(config,state);
      }
    }
    for(const name of live)if(!announced.has(name)){
      console.log(`  ${name}: https://${config.projects[name].hostname}/mcp (OAuth; ${await readMode(dirname(file),config.projects[name])})`);
      announced.add(name);
    }
    for(const name of announced)if(!live.includes(name)){console.log(`  ${name}: offline; its MCP URL is retained for the next start`);announced.delete(name);}
  };
}
