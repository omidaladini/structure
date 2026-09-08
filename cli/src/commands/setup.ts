import { mkdir, access } from 'fs/promises';
import { spawn } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { STRUCTURE_HOME } from '../config.js';
import { findDocker, dockerEnv, checkDocker, hostUserEnv } from '../docker.js';

export async function setup(): Promise<void> {
  const dockerPath = await findDocker();
  checkDocker(dockerPath);

  const claudeDir = join(STRUCTURE_HOME, 'claude');
  await mkdir(claudeDir, { recursive: true });

  // Read docker_image from config if available, otherwise default
  let imageName = 'structure:latest';
  const configPath = join(STRUCTURE_HOME, 'config.yaml');
  if (existsSync(configPath)) {
    const match = readFileSync(configPath, 'utf-8').match(/^docker_image:\s*(.+)$/m);
    if (match) imageName = match[1].trim();
  }

  const claudeJson = join(STRUCTURE_HOME, 'claude.json');
  if (!existsSync(claudeJson)) {
    const { writeFile } = await import('fs/promises');
    await writeFile(claudeJson, '{}');
  }

  console.log('Authenticating Claude for containers...');
  console.log('This will open your browser to sign in.\n');

  const args = [
    'run',
    '--rm',
    '-it',
    '--name', 'structure-setup',
    ...hostUserEnv(),
    '-v', `${claudeDir}:/home/dev/.claude:rw`,
    '-v', `${claudeJson}:/home/dev/.claude.json:rw`,
    '-w', '/app',
    imageName,
    'claude', 'auth', 'login',
  ];

  const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });

  docker.on('close', async (code) => {
    if (code === 0) {
      try {
        await access(join(claudeDir, '.credentials.json'));
        console.log('\nSetup complete! Credentials saved to ~/.structure/claude/');
        console.log('You can now run: ./structure claude <app>');
      } catch {
        console.log('\nSetup complete. Run ./structure claude <app> to start.');
      }
    }
    process.exit(code ?? 0);
  });
}
