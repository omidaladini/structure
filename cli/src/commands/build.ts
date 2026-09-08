import { spawn } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { findDocker, dockerEnv, checkDocker } from '../docker.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCKER_DIR = join(__dirname, '..', '..', '..', 'docker');

interface ImageDef {
  tag: string;
  dockerfile: string;
}

// Every image structure knows how to build. `structure:latest` is the default
// Alpine base; `structure:debian` is for apps whose setup.sh needs apt/glibc
// (selected per-app via the `image` field in .structure).
const IMAGES: ImageDef[] = [
  { tag: 'structure:latest', dockerfile: 'Dockerfile' },
  { tag: 'structure:debian', dockerfile: 'Dockerfile.debian' },
];

function buildImage(dockerPath: string, image: ImageDef, noCache: boolean): Promise<number> {
  return new Promise((resolve) => {
    console.log(`\nBuilding ${image.tag} (${image.dockerfile})...`);
    console.log('---');

    const args = [
      'build',
      ...(noCache ? ['--no-cache'] : []),
      '-t', image.tag,
      '-f', join(DOCKER_DIR, image.dockerfile),
      DOCKER_DIR,
    ];

    const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });
    docker.on('close', (code) => resolve(code ?? 1));
  });
}

export async function build(noCache: boolean = false): Promise<void> {
  const dockerPath = await findDocker();
  checkDocker(dockerPath);

  if (noCache) console.log('Cache disabled — pulling fresh layers');

  for (const image of IMAGES) {
    const code = await buildImage(dockerPath, image, noCache);
    if (code !== 0) {
      console.error(`\nFailed to build ${image.tag}`);
      process.exit(code);
    }
    console.log(`Successfully built ${image.tag}`);
  }
}
