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

const [command, name] = process.argv.slice(2);

if (!command) {
  console.log(`Usage:
  ./structure init             - Create ~/.structure/ with config
  ./structure new <app>        - Create new app
  ./structure lib <name>       - Create new library
  ./structure run <app>        - Run app (executes run.sh)
  ./structure claude <app> [args] - Run Claude in sandboxed container (remote session on by default; --no-remote to disable)
  ./structure shell <app>      - Open shell in sandboxed container
  ./structure exec <app> <cmd> - Execute command in container
  ./structure expose <app>     - Expose app via ngrok
  ./structure setup            - Authenticate Claude for containers
  ./structure build            - Build Docker image`);
  process.exit(0);
}

switch (command) {
  case 'init':
    await init();
    break;
  case 'claude':
    if (!name) {
      console.error('Error: app name required');
      process.exit(1);
    }
    const claudeArgs = process.argv.slice(4);  // Everything after 'claude <app>'
    await claudeApp(name, claudeArgs);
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
  case 'setup':
    await setup();
    break;
  case 'build':
    const noCache = process.argv.slice(3).includes('--no-cache');
    await build(noCache);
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
