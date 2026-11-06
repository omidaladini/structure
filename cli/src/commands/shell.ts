import { access } from 'fs/promises';
import { join } from 'path';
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
  isContainerRunning,
  dockerEnv,
} from '../docker.js';
import { spawn } from 'child_process';

export async function shellApp(name: string): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${name}' not found at ${appDir}`);
    process.exit(1);
  }

  const dockerPath = await findDocker();
  const containerName = `structure-${name}`;

  // If container is already running, exec into it
  if (isContainerRunning(dockerPath, containerName)) {
    console.log(`Attaching shell to running container: ${containerName}`);
    console.log('---');
    // Attach as `dev` (the entrypoint now starts as root to remap UIDs, so a
    // plain exec would default to root).
    const docker = spawn(dockerPath, ['exec', '-it', '--user', 'dev', containerName, '/bin/bash'], {
      stdio: 'inherit',
      env: dockerEnv(dockerPath),
    });
    docker.on('close', (code) => process.exit(code ?? 0));
    return;
  }

  // Otherwise start a new container
  const appConfig = await readStructureConfig(appDir);
  const libs = await collectLibs(appConfig, config.libs_dir);
  const workspaceFiles = await generateWorkspaceFiles(name, libs, loadMailboxConfig(config));
  await ensureAppDirs(appDir);
  const hostPort = getPortForApp(name);
  const image = appConfig.image || config.docker_image;
  const dockerArgs = buildDockerArgs(name, appDir, libs, config.libs_dir, workspaceFiles, hostPort, image, true, undefined, !!config.cloudflare);

  printMountInfo(name, libs, hostPort, true);

  runDocker(dockerPath, dockerArgs);
}
