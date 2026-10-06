import { spawn, spawnSync } from 'node:child_process';
import { chooseMenu } from './menu.mjs';
import { prepareAll, setupHint, wrapHarness } from './all.mjs';

const config = JSON.parse(process.env.STRUCTURE_LAUNCHER_CONFIG);
delete process.env.STRUCTURE_LAUNCHER_CONFIG;
const menuConfig = {...config, entries:[...config.entries, {name:'all', label:'All', command:['zellij']}]};
let child;
let allSession;
let stopping = false;
const terminal = process.stdin.isTTY ? spawnSync('stty', ['-g'], {stdio:['inherit','pipe','ignore'], encoding:'utf8'}).stdout?.trim() : null;

function restoreTerminal() {
  if (terminal) {
    spawnSync('stty', [terminal], {stdio:['inherit','ignore','ignore']});
    process.stdout.write('\x1b[?1049l\x1b[?25h\x1b[0m');
  }
}
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  child?.kill('SIGTERM');
  allSession?.cleanup();
  allSession = undefined;
  restoreTerminal();
  console.log(process.env.STRUCTURE_PERSISTENT === '1' ? '\n  Detached. Codex and workspace services are still running.' : '\n  Tucking the container in. Bye!');
  // The entrypoint started PostgreSQL as dev. Stop it cleanly on an explicit exit.
  if (!process.env.STRUCTURE_MAIL_ADMIN) spawnSync('pg_ctl', ['-D', '/var/lib/postgresql/data', '-m', 'fast', '-w', 'stop'], {stdio:'ignore', timeout:10000});
  process.exit(code);
}
process.on('SIGTERM', () => shutdown(143));
process.on('SIGHUP', () => shutdown(129));
// The foreground harness receives terminal Ctrl-C too. Keep its parent alive.
process.on('SIGINT', () => {});

async function launch(command, env = process.env, label = command[0]) {
  console.log(`\n  Opening ${label}...\n`);
  const result = await new Promise(resolve => {
    child = spawn(command[0], command.slice(1), {stdio:'inherit', env});
    child.once('error', error => { console.log(`\n  Could not open harness: ${error.message}`); resolve(null); });
    child.once('exit', (code, signal) => resolve(signal ?? code));
  });
  child = undefined;
  restoreTerminal();
  if (result) console.log(`\n  Harness exited (${result}). Your container is still here.`);
}

let notice = '';
let selected = 0;
if (config.initial) {
  const entry=config.entries.find(e=>e.command?.[0]===config.initial[0]);
  await launch(entry?wrapHarness({...entry,command:config.initial}):config.initial, process.env, entry?.label || config.initial[0]);
}
while (!stopping) {
  const answer = await chooseMenu(menuConfig, notice, selected);
  notice = '';
  if (['0', 'exit', 'quit', 'q'].includes(answer)) shutdown();
  if (!answer) continue;
  const entry = menuConfig.entries.find((entry, i) => answer === String(i + 1) || answer === entry.name || answer.replace(/\s+/g, '') === entry.label.toLowerCase().replace(/\s+/g, ''));
  if (!entry) { notice = 'Pick a number or type a harness name'; continue; }
  selected = menuConfig.entries.indexOf(entry);
  if (entry.name === 'all') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      notice = 'All needs an interactive terminal';
      continue;
    }
    try {
      allSession = prepareAll(config);
      await launch(allSession.command, allSession.env);
    } catch (error) { notice = `Could not open All: ${error.message}`; }
    finally { allSession?.cleanup(); allSession = undefined; }
    continue;
  }
  if (!entry.command) {
    notice = `Exit container (0), then run:\n${setupHint(entry, config.app)}`;
    continue;
  }
  await launch(wrapHarness(entry), process.env, entry.label);
}
