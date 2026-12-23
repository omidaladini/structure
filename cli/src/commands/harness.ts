import { configureWorkspaceAccess } from '../workspace-access.js';
import { launchWorkspace, webPort } from './workspace.js';
import { access, stat } from 'fs/promises';
import { join } from 'path';
import { HARNESSES, harnessForApp, seedHarnessFiles, type HarnessDescriptor } from '../harness.js';
import { loadConfig, loadMailboxConfig } from '../config.js';
import {
  findDocker,
  getPortForApp,
  readStructureConfig,
  collectLibs,
  generateWorkspaceFiles,
  buildDockerArgs,
  printMountInfo,
  runDocker,
  ensureAppDirs,
  ensureHarnessSharedFiles,
} from '../docker.js';

export async function runHarness(harness: HarnessDescriptor | undefined, name: string, harnessArgs: string[] = []): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${name}' not found at ${appDir}`);
    process.exit(1);
  }

  const candidates = Object.values(HARNESSES).map(h => harnessForApp(h, name));
  if (harness) harness = candidates.find(h => h.name === harness!.name)!;
  const once = harnessArgs.includes('--once');
  harnessArgs = harnessArgs.filter(arg => arg !== '--once');
  const direct = !!harness && (once || isOneShot(harness, harnessArgs));
  if (harness) {
    await seedHarnessFiles(harness);
    await ensureHarnessSharedFiles(harness, true);
  }
  const available: HarnessDescriptor[] = [];
  if (!direct) {
    for (const candidate of candidates) {
      await seedHarnessFiles(candidate);
      const files = [...candidate.requiredSharedFiles(),
        ...candidate.defaults().map(file => ({path: file.path, optionalAtLaunch: false}))];
      const ready = await Promise.all(files.map(file => stat(file.path).then(
        s => s.isFile(),
        error => error.code === 'ENOENT' && !!file.optionalAtLaunch,
      )));
      if (ready.every(Boolean)) available.push(candidate);
    }
  }
  const mountedHarness: HarnessDescriptor = direct ? harness! : {
    ...HARNESSES.claude,
    name: 'launcher', displayName: 'harness launcher',
    perAppDirs: [...new Set(available.flatMap(h => h.perAppDirs))],
    containerEnv: ctx => available.flatMap(h => h.containerEnv(ctx)),
    mounts: ctx => available.flatMap(h => h.mounts(ctx)),
    apiKeyEnvVars: [...new Set(available.flatMap(h => h.apiKeyEnvVars))],
  };

  const appConfig = await readStructureConfig(appDir);
  const libs = await collectLibs(appConfig, config.libs_dir);
  await ensureAppDirs(appDir, mountedHarness);
  const hostPort = getPortForApp(name);
  const image = appConfig.image || config.docker_image;
  const createArgs = async (staging?: string) => {
    const files = await generateWorkspaceFiles(name, libs, loadMailboxConfig(config), staging);
    return buildDockerArgs(name, appDir, libs, config.libs_dir, files, hostPort, image,
      direct ? !isOneShot(harness!, harnessArgs) : true, mountedHarness, !!config.cloudflare);
  };

  const command = (selected: HarnessDescriptor, args: string[]) => {
    let passthrough = args;
    let remoteArgs: string[] = [];
    if (selected.remoteControl) {
      const remoteOff = args.includes('--no-remote');
      passthrough = args.filter(a => a !== '--no-remote');
      if (config.remote_control && !remoteOff && !passthrough.includes('--remote-control')) {
        remoteArgs = selected.remoteControl(name);
      }
    }
    return [selected.binary, ...selected.autoApproveArgs, ...remoteArgs, ...passthrough];
  };
  const dockerPath = await findDocker();
  if (direct) {
    const dockerArgs = await createArgs();
    if (isOneShot(harness!, harnessArgs)) dockerArgs.splice(1, 0, '-i');
    dockerArgs.push(...command(harness!, harnessArgs));
    printMountInfo(name, libs, hostPort, false, harness!.displayName);
    runDocker(dockerPath, dockerArgs);
    return;
  }

  await configureWorkspaceAccess(name, config);
  const entries = candidates.map(h => ({
    name: h.name, label: h.displayName,
    command: available.includes(h) ? command(h, []) : null,
  }));
  const launcher = {
    app: name, entries,
    animation: process.env.STRUCTURE_ANIMATION === 'on' ||
      (process.env.STRUCTURE_ANIMATION !== 'off' && !process.env.SSH_CONNECTION && !process.env.SSH_TTY),
    initial: harness && available.includes(harness) ? command(harness, harnessArgs) : null,
  };
  printMountInfo(name, libs, hostPort, false, 'harness launcher');
  try {
    await launchWorkspace(dockerPath, name, launcher, async staging => {
      const dockerArgs = await createArgs(staging);
      // Docker's init reaps orphaned descendants of harnesses between switches.
      dockerArgs.splice(1, 0, '--init', '-e', `STRUCTURE_LAUNCHER_CONFIG=${JSON.stringify(launcher)}`);
      dockerArgs.splice(dockerArgs.indexOf('--rm'), 1);
      dockerArgs.splice(dockerArgs.indexOf('-it'), 1);
      dockerArgs.splice(1, 0, '-d', '--label', 'structure.runtime=web-v1', '--restart', 'unless-stopped',
        '-e', 'STRUCTURE_PERSISTENT=1', '-p', `127.0.0.1:${webPort(name)}:4546`);
      dockerArgs.push('node', '/usr/local/lib/structure/mail/dist/persistent.mjs');
      return dockerArgs;
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

// Batch commands retain their exit status and work without an allocated TTY.
export function isOneShot(harness: HarnessDescriptor, args: string[]): boolean {
  if (args.some(a => ['--help', '-h', '--version', '-v'].includes(a))) return true;
  if (harness.name === 'claude') return args.some(a => a === '-p' || a === '--print' || a.startsWith('--print='));
  if (harness.name === 'codex') return ['exec', 'e', 'review', 'login', 'logout'].includes(args[0]);
  return ['run', 'auth', 'providers', 'models', 'stats', 'export'].includes(args[0]);
}
