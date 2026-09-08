import { access } from 'fs/promises';
import { join } from 'path';
import { loadConfig } from '../config.js';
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
  ensureClaudeSharedFiles,
} from '../docker.js';

// Local-time stamp (YYYY-MM-DD-HHmm) used to keep repeated sessions for the same
// app distinct in the /resume picker and the Claude app.
function sessionTimestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export async function claudeApp(name: string, claudeArgs: string[] = []): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${name}' not found at ${appDir}`);
    process.exit(1);
  }

  await ensureClaudeSharedFiles();

  const appConfig = await readStructureConfig(appDir);
  const libs = await collectLibs(appConfig, config.libs_dir);
  const workspaceFiles = await generateWorkspaceFiles(name, libs);
  await ensureAppDirs(appDir);
  const hostPort = getPortForApp(name);
  const image = appConfig.image || config.docker_image;
  const dockerArgs = buildDockerArgs(name, appDir, libs, config.libs_dir, workspaceFiles, hostPort, image);

  // Resolve remote-control behaviour. `--no-remote` is a structure-level flag
  // (consumed here, never forwarded); everything else passes through to claude.
  const remoteControlOff = claudeArgs.includes('--no-remote');
  const passthrough = claudeArgs.filter((a) => a !== '--no-remote');
  // If the user drives naming themselves via --remote-control, don't inject ours.
  const userNamedRemote = passthrough.includes('--remote-control');

  const remoteArgs: string[] = [];
  if (config.remote_control && !remoteControlOff && !userNamedRemote) {
    const sessionName = `${name}-${sessionTimestamp()}`;
    remoteArgs.push('--remote-control', sessionName, '-n', sessionName);
  }

  // Add Claude command with any extra args
  dockerArgs.push('claude', '--dangerously-skip-permissions', ...remoteArgs, ...passthrough);

  printMountInfo(name, libs, hostPort, false);

  const dockerPath = await findDocker();
  runDocker(dockerPath, dockerArgs);
}
