import { spawn } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { STRUCTURE_HOME } from '../config.js';
import { findDocker, dockerEnv, checkDocker } from '../docker.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCKER_DIR = join(__dirname, '..', '..', '..', 'docker');

export async function build(noCache: boolean = false): Promise<void> {
  const dockerPath = await findDocker();
  checkDocker(dockerPath);

  // Build only needs docker_image — read it from config if available, otherwise default
  let imageName = 'structure:latest';
  const configPath = join(STRUCTURE_HOME, 'config.yaml');
  if (existsSync(configPath)) {
    const match = readFileSync(configPath, 'utf-8').match(/^docker_image:\s*(.+)$/m);
    if (match) imageName = match[1].trim();
  }

  console.log(`Building Docker image: ${imageName}`);
  console.log(`Using Dockerfile from: ${DOCKER_DIR}`);
  if (noCache) console.log('Cache disabled — pulling fresh layers');
  console.log('---');

  const args = [
    'build',
    ...(noCache ? ['--no-cache'] : []),
    '-t', imageName,
    '-f', join(DOCKER_DIR, 'Dockerfile'),
    DOCKER_DIR,
  ];

  const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });

  docker.on('close', (code) => {
    if (code === 0) {
      console.log(`\nSuccessfully built ${imageName}`);
    }
    process.exit(code ?? 0);
  });
}
