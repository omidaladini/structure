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
} from '../docker.js';

export async function runApp(name: string): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${name}' not found at ${appDir}`);
    process.exit(1);
  }

  // Check if run.sh exists
  const runScript = join(appDir, 'run.sh');
  try {
    await access(runScript);
  } catch {
    console.error(`Error: run.sh not found in ${appDir}`);
    console.error('Create a run.sh script to define how to run this app');
    process.exit(1);
  }

  const appConfig = await readStructureConfig(appDir);
  const libs = await collectLibs(appConfig, config.libs_dir);
  const workspaceFiles = await generateWorkspaceFiles(name, libs, loadMailboxConfig(config));
  await ensureAppDirs(appDir);
  const hostPort = getPortForApp(name);
  const image = appConfig.image || config.docker_image;
  const dockerArgs = buildDockerArgs(name, appDir, libs, config.libs_dir, workspaceFiles, hostPort, image, true, undefined, !!config.cloudflare);

  // Run the run.sh script
  dockerArgs.push('bash', 'run.sh');

  printMountInfo(name, libs, hostPort, false);

  const dockerPath = await findDocker();
  runDocker(dockerPath, dockerArgs);
}
