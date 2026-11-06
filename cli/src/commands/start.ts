import { findDocker, runDocker, runDockerCapture } from '../docker.js';
import { runHarness } from './harness.js';
import { inspectWorkspace, workspaceAttachUser } from './workspace.js';

// Run inside the existing container: older images need no new helper installed.
// Inspect live servers, not cached layouts or stale sockets (which could resurrect
// commands). /proc start times let us prefer the original session over duplicates.
export const discoverSessionsScript = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const app = process.argv[1];
const sessions = [];
for (const pid of fs.readdirSync('/proc')) {
  if (!/^\d+$/.test(pid)) continue;
  try {
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
    if (path.basename(args[0]) !== 'zellij' || args[1] !== '--server') continue;
    const socket = args[2];
    const socketDir = path.dirname(path.dirname(socket));
    const directory = path.dirname(socketDir);
    const suffix = path.basename(directory).match(/^structure-all-([a-zA-Z0-9]+)$/)?.[1];
    const name = path.basename(socket);
    if (!suffix || path.basename(socketDir) !== 'sockets' ||
        name !== 'container-' + app.slice(0, 32) + '-' + suffix) continue;
    if (!fs.statSync(socket).isSocket() || !fs.statSync(path.join(directory, 'config.kdl')).isFile()) continue;
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const started = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    if (Number.isFinite(started)) sessions.push({name, directory, started});
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
  }
}
sessions.sort((a, b) => a.started - b.started || a.name.localeCompare(b.name));
process.stdout.write(JSON.stringify(sessions));
`;

export const attachSessionScript = String.raw`
const {spawnSync} = require('node:child_process');
const [directory, name] = process.argv.slice(1);
const env = {...process.env};
for (const key of Object.keys(env)) if (key.startsWith('ZELLIJ')) delete env[key];
env.ZELLIJ_CONFIG_DIR = directory;
env.ZELLIJ_SOCKET_DIR = directory + '/sockets';
const child = spawnSync('zellij', ['--config', directory + '/config.kdl', 'attach', name], {env, stdio: 'inherit'});
if (child.error) console.error(child.error.message);
process.exit(child.status ?? 1);
`;

export async function startWorkspace(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid app name');
  const docker = await findDocker();
  const existing = inspectWorkspace(docker, name);
  if (existing?.State?.Running && existing.Config?.Labels?.['structure.runtime'] === 'web-v1') {
    const user = workspaceAttachUser(existing.Config.Env);
    const container = `structure-${name}`;
    const result = await runDockerCapture(docker, [
      'exec', '--user', user, container, 'node', '-e', discoverSessionsScript, name,
    ]);
    if (result.exitCode) throw new Error(result.stderr || `Could not check live sessions for ${name}`);
    const sessions: {name: string; directory: string; started: number}[] = JSON.parse(result.stdout);
    const session = sessions[0];
    if (session) {
      console.log(`Reattaching to ${name}.`);
      runDocker(docker, [
        'exec', '-it', '--user', user, '-e', 'HOME=/home/dev',
        ...(process.env.TERM ? ['-e', `TERM=${process.env.TERM}`] : []),
        container, 'node', '-e', attachSessionScript, session.directory, session.name,
      ]);
      return;
    }
  }
  await runHarness(undefined, name);
}
