import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, STRUCTURE_HOME } from '../config.js';
import { apiToken, tunnelConfig, CONFIG_EXAMPLE } from '../tunnel/config.js';
import { CloudflareAPI, inspectCloudflare, provision, verifyAccess, dnsChanges, namespaceApps, type TunnelState } from '../tunnel/cloudflare.js';
import { ensureBinary } from '../tunnel/binary.js';
import { appRoutes } from '../tunnel/router.js';
import { runForeground } from '../tunnel/runtime.js';
import { readMcpConfig } from '../mcp/config.js';
import { knownMcpApp, verifyMcpConfig } from '../mcp/cloudflare.js';
import { projectDiscovery } from '../mcp/discovery.js';
import { WorkspaceSource } from '../mcp/source.js';
import { listApps, formatAppList } from '../tunnel/list.js';

async function readState(path:string): Promise<TunnelState | undefined> {
  let text:string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const state = JSON.parse(text) as TunnelState;
  if (state.version !== 1 || !state.domain || !state.zone || !state.accountId || !state.zoneId || !state.name || !state.teamName || !state.tunnelSecret) {
    throw new Error('Invalid tunnel state. Restore ~/.structure/tunnel/state.json from backup.');
  }
  return state;
}

async function saveState(path:string, state:TunnelState): Promise<void> {
  const staged = `${path}.${process.pid}.tmp`;
  try { await writeFile(staged, JSON.stringify(state, null, 2) + '\n', {mode:0o600}); await rename(staged, path); }
  finally { await rm(staged, {force:true}); }
}

// One foreground owner per Structure home. A stale lock is left explicit after
// an uncatchable kill/power loss instead of risking a second connector.
async function lock(directory:string): Promise<() => Promise<void>> {
  const path = join(directory, 'command.lock');
  let file;
  try { file = await open(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Tunnel setup/start already owns ${path}. Stop only the existing tunnel command with Ctrl-C, then run structure mcp tunnel. Agents and Zellij tabs keep running. If the tunnel process crashed, confirm it has stopped before removing the stale lock.`);
    throw error;
  }
  await file.writeFile(String(process.pid));
  await file.close();
  return () => rm(path, {force:true});
}

export async function tunnel(args:string[], discoverMcp = false): Promise<void> {
  const [action, ...flags] = args;
  if (action === '--help' || action === 'help') {
    console.log(`Usage: structure tunnel setup [--migrate-ngrok] [--reconcile-access]\n       structure tunnel start\n       structure tunnel list [--all]\n\nGlobal config.yaml section:\n${CONFIG_EXAMPLE}\nStore cloudflare.api_token in secrets.yaml (mode 600), or set CLOUDFLARE_API_TOKEN.\nSetup requires an existing Google identity provider and an active wildcard edge certificate.\nList checks local app ports without accessing Cloudflare or changing the running tunnel.\n--reconcile-access replaces only this app\'s policy attachments with the configured Google/email allowlist; account-level reusable policies are preserved.\nSee README for account setup and scoped API token permissions.`);
    return;
  }
  const allowedFlags:Record<string, string[]> = {setup:['--migrate-ngrok','--reconcile-access'], start:[], list:['--all']};
  if (!Object.hasOwn(allowedFlags, action) || flags.some(f => !allowedFlags[action].includes(f))) {
    throw new Error('Usage: structure tunnel setup [--migrate-ngrok] [--reconcile-access] | structure tunnel start | structure tunnel list [--all]');
  }
  const config = loadConfig();
  const settings = tunnelConfig(config);
  // Listing can run alongside setup/start. It needs no ownership lock, saved
  // credentials, Cloudflare API token, or connector installation.
  if (action === 'list') {
    console.log(formatAppList(await listApps(config.apps_dir, settings.domain), flags.includes('--all')));
    return;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop);
  let release:(() => Promise<void>) | undefined;
  try {
    const directory = join(STRUCTURE_HOME, 'tunnel');
    await mkdir(directory, {recursive:true, mode:0o700});
    release = await lock(directory);
    const path = join(directory, 'state.json');
    const previous = await readState(path);
    const routes = await appRoutes(config.apps_dir);
    const api = new CloudflareAPI(await apiToken(), fetch, abort.signal);
    console.log('Checking Cloudflare zone, Google login, certificate coverage, and existing routes…');
    const inventory = await inspectCloudflare(api, settings);
    abort.signal.throwIfAborted();
    const mcpFile = join(directory, 'mcp.json');
    const mcpConfig = await readMcpConfig(mcpFile);
    if (mcpConfig && !previous) throw new Error('MCP configuration exists without its tunnel state; restore state.json.');
    if (previous) await verifyMcpConfig(api,mcpConfig,settings,previous,inventory);
    const browserInventory = {...inventory,apps:inventory.apps.filter(app=>!knownMcpApp(app,mcpConfig))};
    if (action === 'setup') {
      // Finish local installation before publishing routes. Downloads are pinned
      // and validated; neither cloudflared nor any app is started by setup.
      await ensureBinary(STRUCTURE_HOME, true, abort.signal);
      abort.signal.throwIfAborted();
      await provision(api, settings, browserInventory, previous, state => saveState(path, state), flags.includes('--migrate-ngrok'), flags.includes('--reconcile-access'));
      console.log(`Configured *.${settings.domain} with Google access for ${settings.emails.join(', ')}.`);
      console.log('Run structure tunnel start in a terminal to make apps reachable.');
    } else {
      if (!previous?.ready || !previous.tunnelId || !previous.accessId || !previous.audience) throw new Error('Run structure tunnel setup first.');
      if (previous.domain !== settings.domain || previous.zoneId !== inventory.zone.id || previous.accountId !== inventory.zone.account.id || previous.teamName !== inventory.teamName) {
        throw new Error('Tunnel configuration/account changed. Run structure tunnel setup.');
      }
      if (namespaceApps(settings, browserInventory.apps).some(app => app.id !== previous.accessId)) throw new Error('An overlapping Access application exists. Resolve it before starting this tunnel.');
      await verifyAccess(api, settings, previous, inventory.providerId);
      const changes = dnsChanges(settings, inventory.records, previous.tunnelId, false);
      if (changes.length || !inventory.records.some(r => r.name === `*.${settings.domain}` && r.type === 'CNAME' && r.proxied && r.content === `${previous.tunnelId}.cfargotunnel.com`)) {
        throw new Error('Tunnel DNS is missing or changed. Run structure tunnel setup.');
      }
      const binary = await ensureBinary(STRUCTURE_HOME, false, abort.signal);
      for (const [name, port] of routes) console.log(`  https://${name}.${settings.domain}/ -> 127.0.0.1:${port}`);
      const refresh = discoverMcp ? projectDiscovery(api,settings,previous,config.apps_dir,mcpFile,new WorkspaceSource(config.apps_dir)) : undefined;
      if (refresh) {
        console.log('Discovering live projects. Add the desired URLs to ChatGPT once, using OAuth.');
        await refresh();
      }
      process.exitCode = await runForeground(binary, directory, previous, config.apps_dir, abort.signal, refresh);
    }
  } catch (error) {
    if (abort.signal.aborted) process.exitCode = 130;
    else throw error;
  } finally {
    if (release) await release();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.removeListener(signal, stop);
  }
}
