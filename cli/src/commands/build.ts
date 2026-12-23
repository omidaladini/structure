import { spawn } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { findDocker, dockerEnv, checkDocker, checkDesktopEngine } from '../docker.js';
import { resolveHarnessVersions, type HarnessVersions } from '../harness-versions.js';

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

function buildImage(dockerPath: string, image: ImageDef, noCache: boolean, versions: HarnessVersions): Promise<number> {
  return new Promise((resolve) => {
    console.log(`\nBuilding ${image.tag} (${image.dockerfile})...`);
    console.log('---');

    const args = [
      'build',
      ...(noCache ? ['--no-cache'] : []),
      ...Object.entries(versions).flatMap(([name, version]) => ['--build-arg', `${name}=${version}`]),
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
  checkDesktopEngine(dockerPath);

  console.log('Checking current harness releases on npm…');
  const versions = await resolveHarnessVersions();
  console.log(`Installing Claude ${versions.CLAUDE_CODE_VERSION}, Codex ${versions.CODEX_VERSION}, OpenCode ${versions.OPENCODE_VERSION} in both images.`);
  if (noCache) console.log('Docker layer cache disabled.');

  for (const image of IMAGES) {
    const code = await buildImage(dockerPath, image, noCache, versions);
    if (code !== 0) {
      console.error(`\nFailed to build ${image.tag}`);
      process.exit(code);
    }
    console.log(`Successfully built ${image.tag}`);
  }
}
