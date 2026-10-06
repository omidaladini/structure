import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { STRUCTURE_HOME, type Config } from './config.js';
import { tunnelConfig } from './tunnel/config.js';

// Publish only verification metadata, never the tunnel secret or API token.
export function workspaceAccess(name: string, config: Config, state: any) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid app name');
  if (!config.cloudflare || !state?.ready) return null;
  const settings = tunnelConfig(config);
  if (state.domain !== settings.domain || state.zone !== settings.zone || !/^[a-z0-9-]+$/.test(state.teamName || '') || typeof state.audience !== 'string' || !state.audience) return null;
  return { hostname: `${name}.${settings.domain}`.toLowerCase(), issuer: `https://${state.teamName}.cloudflareaccess.com`, audience: state.audience, emails: settings.emails };
}
export async function configureWorkspaceAccess(name: string, config: Config) {
  let state: any;
  if (config.cloudflare) {
    try { state = JSON.parse(await readFile(join(STRUCTURE_HOME, 'tunnel/state.json'), 'utf8')); }
    catch(e: any) { if (e.code !== 'ENOENT') throw e; }
  }
  const access = workspaceAccess(name,config,state);
  const dir = join(STRUCTURE_HOME,'codex/apps',name,'structure-web');
  await mkdir(dir,{recursive:true,mode:0o700});
  const file = join(dir,'cloudflare-access.json'), temp = file+'.'+randomUUID();
  try { await writeFile(temp,JSON.stringify(access),{mode:0o600}); await rename(temp,file); }
  finally { await rm(temp,{force:true}); }
  return access;
}
