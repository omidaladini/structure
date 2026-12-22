import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, STRUCTURE_HOME } from '../config.js';
import { accessMode, readMode, writeMode } from '../mcp/access.js';
import { readMcpConfig } from '../mcp/config.js';
import { WorkspaceSource } from '../mcp/source.js';
import { tunnel } from './tunnel.js';

const usage = `Usage: structure mcp tunnel
       structure mcp access [project] [read-only|collaborator|disabled]

Serve OAuth-protected endpoints for live workspaces. Projects start read-only.
Use access to list permissions or change one project. Collaborator grants all
authorized project users a shared ChatGPT inbox and permission to send mail.
Ctrl-C stops the tunnel and leaves agent sessions running. See docs/mcp.md.`;

async function permissions(args: string[]) {
  const [name, value] = args;
  const mode = accessMode.safeParse(value);
  if (args.length > 2 || (value !== undefined && !mode.success)) throw new Error(usage);
  const directory = join(STRUCTURE_HOME, 'tunnel');
  const config = await readMcpConfig(join(directory, 'mcp.json'));
  const projects = Object.entries(config?.projects ?? {}).filter(([id]) => !name || id === name);
  if (!projects.length) throw new Error('No matching MCP project. Start the workspace and run structure mcp tunnel first.');
  for (const [id, project] of projects) {
    if (mode.success) {
      if (mode.data === 'collaborator') {
        if (!project.enabled) throw new Error('Finish MCP provisioning before granting mailbox access.');
        // Verify support and provision the address before publishing a grant.
        await new WorkspaceSource(loadConfig().apps_dir).mail(id, 'list_agents', {});
      }
      await writeMode(directory, project, mode.data);
    }
    const current = project.enabled ? await readMode(directory, project) : 'unprovisioned';
    console.log(`${id}  ${current}  https://${project.hostname}/mcp`);
  }
  if (mode.success) console.log('Updated access. Refresh the tool list in connected clients.');
}

export async function mcp(args: string[]) {
  if (args[0] === 'access') return permissions(args.slice(1));
  if (args.length === 1 && ['--help', 'help'].includes(args[0])) {
    console.log(usage);
    return;
  }
  if (args.length !== 1 || args[0] !== 'tunnel') throw new Error(usage);
  try { await access(join(STRUCTURE_HOME, 'tunnel', 'state.json')); }
  catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    await tunnel(['setup']);
  }
  if (!process.exitCode) await tunnel(['start'], true);
}
