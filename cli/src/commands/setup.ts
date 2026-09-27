import { spawn } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { STRUCTURE_HOME } from '../config.js';
import { HARNESSES, harnessForApp, seedHarnessFiles, type HarnessDescriptor } from '../harness.js';
import { findDocker, dockerEnv, checkDocker, hostUserEnv, ensureHarnessSharedFiles } from '../docker.js';

export async function setup(harness: HarnessDescriptor = HARNESSES.claude, appName?: string): Promise<void> {
  if (harness.name === 'codex') {
    if (!appName) throw new Error('Run: ./structure setup --harness codex <app>. Each app needs an independent login.');
    harness = harnessForApp(harness, appName);
  } else if (appName) {
    throw new Error('An app name is only supported for Codex setup');
  }
  const dockerPath = await findDocker();
  checkDocker(dockerPath);
  await seedHarnessFiles(harness);

  let imageName = 'structure:latest';
  const configPath = join(STRUCTURE_HOME, 'config.yaml');
  if (existsSync(configPath)) {
    const match = readFileSync(configPath, 'utf-8').match(/^docker_image:\s*(.+)$/m);
    if (match) imageName = match[1].trim();
  }

  console.log(`Authenticating ${harness.displayName}${appName ? ` for ${appName}` : ' for containers'}...`);
  console.log('Follow the sign-in instructions in the terminal.\n');
  const args = ['run', '--rm', '-it', '--name', appName ? `structure-${appName}` : 'structure-setup', ...hostUserEnv()];
  // Reserve the same Docker name as app launches so setup and the app cannot
  // concurrently own this login. Docker enforces this atomically.
  if (appName) {
    console.log(`The app container structure-${appName} must be stopped before setup; preserve legacy Codex history first.`);
    args.push(...harness.containerEnv({ appName, appDir: '/app', hostPort: 0 }));
  }
  for (const m of harness.setupMounts()) args.push('-v', `${m.hostPath}:${m.containerPath}:${m.mode}`);
  args.push('-w', '/app', imageName, harness.binary, ...harness.loginArgs);

  const code = await new Promise<number>((resolve, reject) => {
    const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });
    docker.on('error', reject);
    docker.on('close', (code) => resolve(code ?? 1));
  });
  if (code !== 0) process.exit(code);
  await ensureHarnessSharedFiles(harness);
  console.log(`\nSetup complete! Credentials saved to ${join(STRUCTURE_HOME, harness.sharedDirName)}/`);
  console.log(`You can now run: ./structure ${harness.name} ${appName ?? '<app>'}`);
}
