import { readFile, writeFile, access, mkdir } from 'fs/promises';
import { dirname, join } from 'path';
import { spawn, execSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import { STRUCTURE_HOME } from './config.js';

function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

export function getPortForApp(appName: string): number {
  // Deterministic port based on app name: 8000-8999
  return 8000 + (hashString(appName) % 1000);
}

export interface StructureConfig {
  libs?: Record<string, 'read' | 'write'>;
}

export async function findDocker(): Promise<string> {
  const candidates = [
    join(homedir(), '.docker', 'bin', 'docker'),
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  return 'docker';
}

export function checkDocker(dockerPath: string): void {
  if (dockerPath === 'docker') {
    try {
      execSync('docker --version', { stdio: 'ignore' });
    } catch {
      console.error('Error: Docker not found.');
      console.error('Install Docker Desktop: https://www.docker.com/products/docker-desktop/');
      process.exit(1);
    }
  }
}

export function dockerEnv(dockerPath: string): NodeJS.ProcessEnv {
  const dir = dirname(dockerPath);
  const PATH = process.env.PATH?.includes(dir)
    ? process.env.PATH
    : `${dir}:${process.env.PATH}`;
  return { ...process.env, PATH };
}

export async function readStructureConfig(appDir: string): Promise<StructureConfig> {
  try {
    const configPath = join(appDir, '.structure');
    const content = await readFile(configPath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return { libs: {} };
  }
}

export interface MountedLib {
  name: string;
  mode: 'read' | 'write';
}

export interface DockerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function collectLibs(appConfig: StructureConfig, libsDir: string): Promise<MountedLib[]> {
  const libs: MountedLib[] = [];
  if (appConfig.libs) {
    for (const [libName, mode] of Object.entries(appConfig.libs)) {
      const libDir = join(libsDir, libName);
      try {
        await access(libDir);
        libs.push({ name: libName, mode });
      } catch {
        console.warn(`Warning: lib '${libName}' not found, skipping`);
      }
    }
  }
  return libs;
}

export async function ensureAppDirs(appDir: string): Promise<void> {
  await mkdir(join(appDir, 'db'), { recursive: true });
  await mkdir(join(appDir, '.claude'), { recursive: true });
}

export interface WorkspaceFiles {
  workspaceYaml: string;
  packageJson: string;
}

export async function generateWorkspaceFiles(appName: string, libs: MountedLib[]): Promise<WorkspaceFiles> {
  const packages = [
    `apps/${appName}`,
    ...libs.map(l => `libs/${l.name}`)
  ];

  // Generate pnpm-workspace.yaml
  const yaml = `packages:\n${packages.map(p => `  - '${p}'`).join('\n')}\nallowBuilds:\n  esbuild: true\n`;
  const workspaceYaml = join(tmpdir(), `structure-${appName}-workspace.yaml`);
  await writeFile(workspaceYaml, yaml);

  // Generate root package.json with pnpm config
  const rootPkg = {
    name: 'structure-workspace',
    private: true,
  };
  const packageJson = join(tmpdir(), `structure-${appName}-package.json`);
  await writeFile(packageJson, JSON.stringify(rootPkg, null, 2));

  return { workspaceYaml, packageJson };
}

export function buildDockerArgs(
  appName: string,
  appDir: string,
  libs: MountedLib[],
  libsDir: string,
  workspaceFiles: WorkspaceFiles,
  hostPort: number,
  dockerImage: string,
  interactive: boolean = true
): string[] {
  const args = [
    'run',
    '--rm',
  ];

  if (interactive) {
    args.push('-it');
  }

  args.push(
    '--name', `structure-${appName}`,
    // Port mapping: container 3000 -> host port
    '-p', `${hostPort}:3000`,
    // Pass host port so Claude knows the URL
    '-e', `HOST_PORT=${hostPort}`,
    // Tell Claude Code it's in a sandbox (skips trust/confirmation prompts)
    '-e', 'CLAUDE_CODE_SANDBOXED=1',
    // Per-app Claude state (history, sessions, memory)
    '-v', `${join(appDir, '.claude')}:/home/dev/.claude:rw`,
    '-v', `${STRUCTURE_HOME}/claude.json:/home/dev/.claude.json:rw`,
    // Shared credentials and settings staged for entrypoint to copy in
    '-v', `${STRUCTURE_HOME}/claude/.credentials.json:/tmp/structure-credentials.json:ro`,
    '-v', `${STRUCTURE_HOME}/claude/settings.json:/tmp/structure-settings.json:ro`
  );

  // Pass through API key if set (alternative to OAuth)
  if (process.env.ANTHROPIC_API_KEY) {
    args.push('-e', `ANTHROPIC_API_KEY=${process.env.ANTHROPIC_API_KEY}`);
  }

  // Mount app
  args.push(
    '-v', `${appDir}:/app/apps/${appName}:rw`,
    '-v', `${appDir}/.structure:/app/apps/${appName}/.structure:ro`,
    // Mount pnpm workspace files to staging location (copied to /app by entrypoint)
    // Direct bind mounts to /app fail with EBUSY when pnpm tries atomic renames
    '-v', `${workspaceFiles.workspaceYaml}:/tmp/structure-workspace.yaml:ro`,
    '-v', `${workspaceFiles.packageJson}:/tmp/structure-package.json:ro`
  );

  // Mount PostgreSQL data directory
  const dbDir = join(appDir, 'db');
  args.push('-v', `${dbDir}:/var/lib/postgresql/data:rw`);

  // Mount host's $TMPDIR for drag-drop image support (read-only)
  // macOS saves pasted/dropped images to $TMPDIR, which needs to be accessible in the container
  const tmpDir = process.env.TMPDIR || '/tmp';
  const tmpDirClean = tmpDir.replace(/\/$/, ''); // Remove trailing slash if present
  args.push('-v', `${tmpDirClean}:${tmpDirClean}:ro`);

  // Mount libs
  for (const lib of libs) {
    const libDir = join(libsDir, lib.name);
    const mode = lib.mode === 'write' ? 'rw' : 'ro';
    args.push('-v', `${libDir}:/app/libs/${lib.name}:${mode}`);
  }

  args.push('-w', `/app/apps/${appName}`);
  args.push(dockerImage);

  return args;
}

export function printMountInfo(appName: string, libs: MountedLib[], hostPort: number, isShell: boolean): void {
  console.log(`Starting ${isShell ? 'shell' : 'Claude'} for app: ${appName}`);
  console.log(`Web server: http://localhost:${hostPort} (container:3000)`);
  const readLibs = libs.filter(l => l.mode === 'read').map(l => l.name);
  const writeLibs = libs.filter(l => l.mode === 'write').map(l => l.name);
  if (readLibs.length > 0) console.log(`Libs (read-only): ${readLibs.join(', ')}`);
  if (writeLibs.length > 0) console.log(`Libs (read-write): ${writeLibs.join(', ')}`);
  console.log('---');
}

export function isContainerRunning(dockerPath: string, name: string): boolean {
  try {
    const result = execSync(
      `"${dockerPath}" inspect -f '{{.State.Running}}' ${name} 2>/dev/null`,
      { env: dockerEnv(dockerPath), encoding: 'utf-8' }
    );
    return result.trim() === 'true';
  } catch {
    return false;
  }
}

export function runDocker(dockerPath: string, args: string[]): void {
  const docker = spawn(dockerPath, args, { stdio: 'inherit', env: dockerEnv(dockerPath) });
  docker.on('close', (code) => process.exit(code ?? 0));
}

export async function runDockerCapture(
  dockerPath: string,
  args: string[]
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const docker = spawn(dockerPath, args, { stdio: 'pipe', env: dockerEnv(dockerPath) });
    let stdout = '';
    let stderr = '';

    docker.stdout?.on('data', (data) => { stdout += data; });
    docker.stderr?.on('data', (data) => { stderr += data; });

    docker.on('close', (exitCode) => {
      resolve({ stdout, stderr, exitCode: exitCode ?? 1 });
    });
  });
}
