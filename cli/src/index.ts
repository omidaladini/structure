import { stopWorkspace, workspaceWeb } from './commands/workspace.js';
import { startWorkspace } from './commands/start.js';
import { getHarness } from './harness.js';
import { codexApp } from './commands/codex.js';
import { opencodeApp } from './commands/opencode.js';
import { runApp } from './commands/run.js';
import { shellApp } from './commands/shell.js';
import { newApp } from './commands/new.js';
import { newLib } from './commands/lib.js';
import { claudeApp } from './commands/claude.js';
import { setup } from './commands/setup.js';
import { exposeApp } from './commands/expose.js';
import { init } from './commands/init.js';
import { build } from './commands/build.js';
import { execApp } from './commands/exec.js';
import { mcp } from './commands/mcp.js';
import { tunnel } from './commands/tunnel.js';

const [command, name] = process.argv.slice(2);

if (!command) {
  console.log(`Usage:
  ./structure init             - Create ~/.structure/ with config
  ./structure new <app>        - Create new app
  ./structure lib <name>       - Create new library
  ./structure start <app>      - Reattach to live tabs, or start a workspace
  ./structure stop <app>       - Stop the workspace (keep files and history)
  ./structure web <app>        - Show the private Codex chat link
  ./structure run <app>        - Run app (executes run.sh)
  ./structure claude <app> [args] - Run Claude in sandboxed container (remote session on by default; --no-remote to disable)
  ./structure codex <app> [args] - Run Codex in sandboxed container
  ./structure opencode <app> [args] - Run OpenCode in sandboxed container
  ./structure shell <app>      - Open shell in sandboxed container
  ./structure exec <app> <cmd> - Execute command in container
  ./structure expose <app>     - Expose app via ngrok
  ./structure mcp access [app] [read-only|collaborator|disabled] - View or change MCP permissions
  ./structure mcp tunnel      - Serve authenticated MCP endpoints for all live projects
  ./structure tunnel setup    - Configure Cloudflare Tunnel and Google Access
  ./structure tunnel start    - Serve app domains until Ctrl-C (host foreground)
  ./structure tunnel list [--all] - List responding app URLs (or all configured apps)
  ./structure setup [--harness claude|codex|opencode] [app] - Authenticate a harness (default: claude)
  ./structure build            - Build Docker image`);
  process.exit(0);
}

switch (command) {
  case 'web':
  case 'stop':
    try {
      if (!name) throw new Error('App name required');
      await (command === 'web' ? workspaceWeb(name) : stopWorkspace(name));
    } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
    break;
  case 'mcp':
    try { await mcp(process.argv.slice(3)); }
    catch (error) { console.error(`Error: ${(error as Error).message}`); process.exitCode = 1; }
    break;
  case 'tunnel':
    try { await tunnel(process.argv.slice(3)); }
    catch (error) { console.error(`Error: ${(error as Error).message}`); process.exitCode = 1; }
    break;
  case 'init':
    await init();
    break;
  case 'start':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    try { await startWorkspace(name); }
    catch (error) { console.error(`Error: ${(error as Error).message}`); process.exitCode = 1; }
    break;
  case 'claude':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    const claudeArgs = process.argv.slice(4);  // Everything after 'claude <app>'
    await claudeApp(name, claudeArgs);
    break;
  case 'codex':
  case 'opencode':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    await (command === 'codex' ? codexApp : opencodeApp)(name, process.argv.slice(4));
    break;
  case 'run':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    await runApp(name);
    break;
  case 'shell':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    await shellApp(name);
    break;
  case 'new':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    await newApp(name);
    break;
  case 'lib':
    if (!name) {
      console.error('Error: lib name required');
      process.exit(1);
    }
    await newLib(name);
    break;
  case 'expose':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    await exposeApp(name);
    break;
  case 'setup': {
    const args = process.argv.slice(3);
    if (args.length && (![2, 3].includes(args.length) || args[0] !== '--harness' || args[1].startsWith('-'))) {
      console.error('Usage: structure setup [--harness claude|codex|opencode] [app]');
      process.exit(1);
    }
    let harness;
    try {
      harness = getHarness(args[1] ?? 'claude');
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    try { await setup(harness, args[2]); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; }
    break;
  }
  case 'build':
    const noCache = process.argv.slice(3).includes('--no-cache');
    try { await build(noCache); }
    catch (error) { console.error(`Error: ${(error as Error).message}`); process.exitCode = 1; }
    break;
  case 'exec':
    const execCmd = process.argv[4];
    if (!name || !execCmd) {
      console.error('Usage: structure exec <app> <command>');
      process.exit(1);
    }
    await execApp(name, execCmd);
    break;
  default:
    console.error(`Unknown command: ${command}`);
    process.exit(1);
}
