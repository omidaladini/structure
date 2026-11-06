import { readFile, writeFile, access, mkdir, mkdtemp } from 'fs/promises';
import { dirname, join } from 'path';
import { spawn, execSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import type { MailboxConfig } from './config.js';
import type { HarnessDescriptor } from './harness.js';

// On Linux, return `-e HOST_UID=... -e HOST_GID=...` so the container entrypoint
// can remap its `dev` user to the invoking host user, keeping bind-mounted files
// owned by the host. Returns [] on macOS/Windows where Docker maps ownership.
export function hostUserEnv(): string[] {
  if (process.platform !== 'linux') return [];
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return [];
  return [
    '-e', `HOST_UID=${process.getuid()}`,
    '-e', `HOST_GID=${process.getgid()}`,
  ];
}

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
  // Per-app base image override (e.g. "structure:debian"). Falls back to the
  // global config.docker_image when unset.
  image?: string;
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

export async function ensureAppDirs(appDir: string, harness?: HarnessDescriptor): Promise<void> {
  await mkdir(join(appDir, 'db'), { recursive: true });
  for (const dir of harness?.perAppDirs ?? []) {
    await mkdir(join(appDir, dir), { recursive: true });
  }
}

// Verify the shared harness files exist as regular files before Docker mounts
// them. If a mount source path is missing, the Docker daemon (root) silently
// creates it as a root-owned *directory* on the host, which then breaks every
// future run. Fail early with an actionable message instead. Credential files
// inside directory mounts may be absent at launch when native sign-in creates them;
// setup still requires them after reporting a successful login.
export async function ensureHarnessSharedFiles(harness: HarnessDescriptor, forLaunch = false): Promise<void> {
  const checkFile = async (path: string, hint: string, optional = false) => {
    let stat;
    try {
      stat = await import('fs/promises').then((fs) => fs.stat(path));
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      console.error(`Error: ${path} not found.`);
      console.error(hint);
      process.exit(1);
    }
    if (!stat.isFile()) {
      console.error(`Error: ${path} is not a regular file (found a ${stat.isDirectory() ? 'directory' : 'special file'}).`);
      console.error('This usually means Docker auto-created it as a root-owned directory.');
      console.error(`Move the invalid path aside, then follow the setup instruction below.`);
      console.error(hint);
      process.exit(1);
    }
  };

  for (const file of harness.requiredSharedFiles()) await checkFile(file.path, file.hint, forLaunch && file.optionalAtLaunch);
}

export interface WorkspaceFiles {
  workspaceYaml: string;
  packageJson: string;
  mailboxConfig?: string;
}

export async function generateWorkspaceFiles(appName: string, libs: MountedLib[], mailbox?: MailboxConfig): Promise<WorkspaceFiles> {
  const packages = [
    `apps/${appName}`,
    ...libs.map(l => `libs/${l.name}`)
  ];

  // Generate pnpm-workspace.yaml.
  // pnpm 10+ blocks dependency build (postinstall) scripts by default and prints
  // ERR_PNPM_IGNORED_BUILDS for any it skips. `allowBuilds` is pnpm 11's opt-in
  // map (verified against pnpm 11.11 in the image: the `onlyBuiltDependencies`
  // list form is silently ignored). Each entry is `name: true`. List every dep
  // whose build script we want to run — puppeteer must be here or its install
  // is incomplete.
  const allowBuilds = ['esbuild', 'puppeteer'];
  const yaml =
    `packages:\n${packages.map(p => `  - '${p}'`).join('\n')}\n` +
    `allowBuilds:\n${allowBuilds.map(d => `  ${d}: true`).join('\n')}\n`;
  const workspaceYaml = join(tmpdir(), `structure-${appName}-workspace.yaml`);
  await writeFile(workspaceYaml, yaml);

  // Generate root package.json with pnpm config
  const rootPkg = {
    name: 'structure-workspace',
    private: true,
  };
  const packageJson = join(tmpdir(), `structure-${appName}-package.json`);
  await writeFile(packageJson, JSON.stringify(rootPkg, null, 2));

  let mailboxConfig: string | undefined;
  if (mailbox) {
    const directory = await mkdtemp(join(tmpdir(), `structure-${appName}-mailbox-`));
    mailboxConfig = join(directory, 'config.json');
    await writeFile(mailboxConfig, JSON.stringify(mailbox), { mode: 0o600 });
  }
  return { workspaceYaml, packageJson, mailboxConfig };
}

export function buildDockerArgs(
  appName: string,
  appDir: string,
  libs: MountedLib[],
  libsDir: string,
  workspaceFiles: WorkspaceFiles,
  hostPort: number,
  dockerImage: string,
  interactive: boolean = true,
  harness?: HarnessDescriptor,
  loopbackOnly: boolean = false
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
    '-p', `${loopbackOnly ? '127.0.0.1:' : ''}${hostPort}:3000`,
  );

  // On Linux, tell the container to remap its `dev` user to the host UID/GID so
  // files written to bind mounts (app dir, db/, .claude) stay owned by the host
  // user. macOS Docker Desktop maps ownership automatically, so we skip it there.
  args.push(...hostUserEnv());

  args.push('-e', `HOST_PORT=${hostPort}`, '-e', `STRUCTURE_MAIL_APP=${appName}`);
  if (harness) {
    const ctx = { appName, appDir, hostPort };
    args.push(...harness.containerEnv(ctx));
    for (const m of harness.mounts(ctx)) args.push('-v', `${m.hostPath}:${m.containerPath}:${m.mode}`);
    for (const ev of harness.apiKeyEnvVars) {
      if (process.env[ev]) args.push('-e', `${ev}=${process.env[ev]}`);
    }
    if (harness.settingsTargetPath) args.push('-e', `STRUCTURE_SETTINGS_TARGET=${harness.settingsTargetPath}`);
  }

  if (workspaceFiles.mailboxConfig) {
    args.push('-v', `${workspaceFiles.mailboxConfig}:/structure-staging/mailbox.json:ro`);
  }

  // Mount app
  args.push(
    '-v', `${appDir}:/app/apps/${appName}:rw`,
    '-v', `${appDir}/.structure:/app/apps/${appName}/.structure:ro`,
    // Mount pnpm workspace files to staging location (copied to /app by entrypoint)
    // Direct bind mounts to /app fail with EBUSY when pnpm tries atomic renames
    '-v', `${workspaceFiles.workspaceYaml}:/structure-staging/workspace.yaml:ro`,
    '-v', `${workspaceFiles.packageJson}:/structure-staging/package.json:ro`
  );

  // Mount PostgreSQL data directory
  const dbDir = join(appDir, 'db');
  args.push('-v', `${dbDir}:/var/lib/postgresql/data:rw`);

  // Mount host's $TMPDIR for drag-drop image support (read-only).
  // macOS saves pasted/dropped images to $TMPDIR (e.g. /var/folders/.../T/),
  // which needs to be accessible in the container at the same path.
  // On Linux $TMPDIR is typically unset and would resolve to /tmp; mounting the
  // host /tmp read-only over the container's own /tmp breaks anything that
  // writes there (Claude, npm, postgres), so we only mount a non-/tmp TMPDIR.
  const tmpDir = process.env.TMPDIR;
  if (tmpDir) {
    const tmpDirClean = tmpDir.replace(/\/$/, ''); // Remove trailing slash if present
    if (tmpDirClean && tmpDirClean !== '/tmp') {
      args.push('-v', `${tmpDirClean}:${tmpDirClean}:ro`);
    }
  }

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

export function printMountInfo(appName: string, libs: MountedLib[], hostPort: number, isShell: boolean, harnessName = 'Claude'): void {
  console.log(`Starting ${isShell ? 'shell' : harnessName} for app: ${appName}`);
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
