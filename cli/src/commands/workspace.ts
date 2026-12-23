import { configureWorkspaceAccess } from '../workspace-access.js';
import { execFileSync } from 'node:child_process';
import { findDocker, dockerEnv, getPortForApp, runDocker, runDockerCapture } from '../docker.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { loadConfig, STRUCTURE_HOME } from '../config.js';

const runtime = join(STRUCTURE_HOME, 'runtime');
const stagingLabel = 'structure.staging';

async function removeStaging(id: unknown) {
  // Never interpret container metadata as a path.
  if (typeof id === 'string' && /^workspace-[A-Za-z0-9]{6}$/.test(id)) {
    await rm(join(runtime, id), { recursive: true, force: true });
  }
}

export const webPort = (app: string) => getPortForApp(app) + 10_000;
function containerName(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid app name');
  return `structure-${name}`;
}
export function inspectWorkspace(docker: string, name: string): any {
  try { return JSON.parse(execFileSync(docker, ['inspect', containerName(name)], { encoding: 'utf8', stdio: ['ignore','pipe','ignore'], env: dockerEnv(docker) }))[0]; }
  catch { return null; }
}
// Docker resolves named users when exec starts, before entrypoint UID remapping
// may have finished. Attach with the final identity from the container config.
export function workspaceAttachUser(env: string[] = []): string {
  const value = (name: string) => env.find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  const uid = value('HOST_UID'), gid = value('HOST_GID');
  if (!uid && !gid) return 'dev';
  if (!uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid)) throw new Error('Invalid workspace host user mapping');
  return `${uid}:${gid}`;
}
export async function launchWorkspace(docker: string, name: string, launcher: unknown, createArgs: (staging: string) => Promise<string[]>) {
  const container = containerName(name);
  const existing = inspectWorkspace(docker, name);
  if (existing && existing.Config?.Labels?.['structure.runtime'] !== 'web-v1') {
    throw new Error(`${container} is an existing foreground workspace. Leave its work running; stop it deliberately before launching the new persistent workspace.`);
  }
  if (!existing) {
    // Docker needs these bind sources on every restart, even after the host
    // has cleared its temp folder. A reattach must reuse the original files.
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(runtime, 'workspace-'));
    const id = basename(staging);
    try {
      const args = await createArgs(staging);
      args.splice(1, 0, '--label', `${stagingLabel}=${id}`);
      let result = await runDockerCapture(docker, args);
      // Docker Desktop can leave the nested file target in place after a
      // VirtioFS mount failure. Retry only our newly created container by ID.
      if (result.exitCode && result.stderr.includes('create mountpoint for') &&
          result.stderr.includes('/run/host_virtiofs/') && result.stderr.includes('is outside of rootfs')) {
        const created = inspectWorkspace(docker, name);
        if (created?.Id && created.State?.Status === 'created' && created.Config?.Labels?.[stagingLabel] === id) {
          result = await runDockerCapture(docker, ['start', created.Id]);
        }
      }
      if (result.exitCode) throw new Error(result.stderr || 'Could not start workspace');
    } catch (error) {
      // A failed docker run can leave a created container that still owns its mounts.
      if (inspectWorkspace(docker, name)?.Config?.Labels?.[stagingLabel] !== id) await removeStaging(id);
      throw error;
    }
  } else if (!existing.State.Running) {
    const result = await runDockerCapture(docker, ['start', container]);
    if (result.exitCode) throw new Error(result.stderr || 'Could not restart workspace');
  }
  const current = inspectWorkspace(docker, name);
  if (!current?.State?.Running) throw new Error('Workspace stopped during startup. Inspect docker logs and try again.');
  const attachUser = workspaceAttachUser(current.Config?.Env);
  console.log(`Codex chat: http://localhost:${webPort(name)}/codex/ (browser link: structure web ${name})`);
  console.log(`Exit detaches. Stop services with: structure stop ${name}`);
  runDocker(docker, ['exec', '-it', '--user', attachUser, '-e', 'HOME=/home/dev', '-e', `STRUCTURE_LAUNCHER_CONFIG=${JSON.stringify(launcher)}`, container, 'node', '/usr/local/lib/structure/mail/dist/attach.mjs']);
}
export async function stopWorkspace(name: string) {
  const docker = await findDocker(), container = containerName(name);
  const current = inspectWorkspace(docker, name);
  if (!current) throw new Error('Workspace is not running');
  if (current.Config?.Labels?.['structure.runtime'] !== 'web-v1') throw new Error('This is a foreground workspace. Exit its original launcher to stop it.');
  const stopped = await runDockerCapture(docker, ['stop', '--time', '20', current.Id]);
  if (stopped.exitCode) throw new Error(stopped.stderr);
  const removed = await runDockerCapture(docker, ['rm', current.Id]);
  if (removed.exitCode) throw new Error(removed.stderr);
  await removeStaging(current.Config.Labels[stagingLabel]);
  console.log(`Stopped ${name}. Project files, database and Codex history are saved.`);
}
export async function workspaceWeb(name: string) {
  const docker = await findDocker();
  const current = inspectWorkspace(docker, name);
  if (!current?.State?.Running || current.Config?.Labels?.['structure.runtime'] !== 'web-v1') throw new Error(`Start the new workspace first: structure start ${name}`);
  const config = loadConfig();
  const access = await configureWorkspaceAccess(name,config);
  if (access) { console.log(`Codex web chat (Google sign-in):\nhttps://${access.hostname}/codex/`); return; }
  const result = await runDockerCapture(docker, ['exec','--user','dev',containerName(name),'node','-e',
    'process.stdout.write(require("fs").readFileSync(require("path").join(process.env.CODEX_HOME || "/home/dev/.codex", "structure-web/access-key"), "utf8").trim())']);
  if (result.exitCode || !/^[a-f0-9]{64}$/.test(result.stdout)) throw new Error('Web service is starting. Try again shortly.');
  const suffix = `/codex/#key=${result.stdout}`;
  console.log(`Private local link:\nhttp://localhost:${webPort(name)}${suffix}`);

}
