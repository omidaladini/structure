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
} from '../docker.js';

export async function claudeApp(name: string, claudeArgs: string[] = []): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${name}' not found at ${appDir}`);
    process.exit(1);
  }

  const appConfig = await readStructureConfig(appDir);
  const libs = await collectLibs(appConfig, config.libs_dir);
  const workspaceFiles = await generateWorkspaceFiles(name, libs);
  await ensureAppDirs(appDir);
  const hostPort = getPortForApp(name);
  const dockerArgs = buildDockerArgs(name, appDir, libs, config.libs_dir, workspaceFiles, hostPort, config.docker_image);

  // Add Claude command with any extra args
  dockerArgs.push('claude', '--dangerously-skip-permissions', ...claudeArgs);

  printMountInfo(name, libs, hostPort, false);

  const dockerPath = await findDocker();
  runDocker(dockerPath, dockerArgs);
}
