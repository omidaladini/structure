import { mkdir, access } from 'fs/promises';
import { spawn } from 'child_process';
import { join } from 'path';
import { STRUCTURE_HOME, loadConfig } from '../config.js';
import { findDocker, dockerEnv } from '../docker.js';

export async function setup(): Promise<void> {
  const config = loadConfig();
  const claudeDir = join(STRUCTURE_HOME, 'claude');

  try {
    await mkdir(claudeDir, { recursive: true });
  } catch {
    // Already exists
  }

  console.log('Setting up Claude authentication for containers...\n');
  console.log('This will:');
  console.log('1. Start a container');
  console.log('2. Run Claude login (opens browser)');
  console.log('3. Save credentials to ~/.structure/claude/');
  console.log('4. Future containers will use these credentials\n');
  console.log('Starting container...\n');

  const dockerPath = await findDocker();

  // Also need .claude.json in home dir
  const claudeJson = join(STRUCTURE_HOME, 'claude.json');

  const args = [
    'run',
    '--rm',
    '-it',
    '--name', 'structure-setup',
    '-v', `${claudeDir}:/home/dev/.claude:rw`,
    '-v', `${claudeJson}:/home/dev/.claude.json:rw`,
    '-w', '/app',
    config.docker_image,
    'claude', '--dangerously-skip-permissions',
  ];

  const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });

  docker.on('close', async (code) => {
    if (code === 0) {
      // Check if credentials were created
      try {
        await access(join(claudeDir, 'credentials.json'));
        console.log('\nSetup complete! Credentials saved to ~/.structure/claude/');
        console.log('You can now run: ./structure claude <app>');
      } catch {
        console.log('\nSetup complete. Run ./structure claude <app> to start.');
      }
    }
    process.exit(code ?? 0);
  });
}
