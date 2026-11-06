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
  runDockerCapture,
  ensureAppDirs,
} from '../docker.js';

export async function execApp(name: string, command: string): Promise<void> {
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
  const workspaceFiles = await generateWorkspaceFiles(name, libs, loadMailboxConfig(config));
  await ensureAppDirs(appDir);
  const hostPort = getPortForApp(name);

  // Build args without -it (non-interactive)
  const dockerArgs = buildDockerArgs(
    name, appDir, libs, config.libs_dir,
    workspaceFiles, hostPort, appConfig.image || config.docker_image,
    false, undefined, !!config.cloudflare
  );

  // Add the command to execute
  dockerArgs.push('sh', '-c', command);

  const dockerPath = await findDocker();
  const result = await runDockerCapture(dockerPath, dockerArgs);

  // Output results
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);

  process.exit(result.exitCode);
}
