import { spawn } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { loadConfig } from '../config.js';
import { findDocker, dockerEnv } from '../docker.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCKER_DIR = join(__dirname, '..', '..', '..', 'docker');

export async function build(noCache: boolean = false): Promise<void> {
  const config = loadConfig();
  const dockerPath = await findDocker();

  console.log(`Building Docker image: ${config.docker_image}`);
  console.log(`Using Dockerfile from: ${DOCKER_DIR}`);
  if (noCache) console.log('Cache disabled — pulling fresh layers');
  console.log('---');

  const args = [
    'build',
    ...(noCache ? ['--no-cache'] : []),
    '-t', config.docker_image,
    '-f', join(DOCKER_DIR, 'Dockerfile'),
    DOCKER_DIR,
  ];

  const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });

  docker.on('close', (code) => {
    if (code === 0) {
      console.log(`\nSuccessfully built ${config.docker_image}`);
    }
    process.exit(code ?? 0);
  });
}
