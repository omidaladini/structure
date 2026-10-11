import { join } from 'path';
import { mkdir, writeFile, stat } from 'fs/promises';
import { STRUCTURE_HOME } from './config.js';

export interface HarnessContext { appName: string; appDir: string; hostPort: number; }
export interface HarnessMount { hostPath: string; containerPath: string; mode: 'ro' | 'rw'; }
export interface SharedFile { path: string; hint: string; optionalAtLaunch?: boolean; }
export interface HarnessDescriptor {
  name: string;
  displayName: string;
  binary: string;
  autoApproveArgs: string[];
  sharedDirName: string;
  memoryFile: 'CLAUDE.md' | 'AGENTS.md';
  perAppDirs: string[];
  containerEnv(ctx: HarnessContext): string[];
  mounts(ctx: HarnessContext): HarnessMount[];
  apiKeyEnvVars: string[];
  settingsTargetPath?: string;
  loginArgs: string[];
  setupMounts(): HarnessMount[];
  defaults(): { path: string; content: string }[];
  requiredSharedFiles(): SharedFile[];
  remoteControl?(appName: string): string[];
}

const shared = (name: string, file: string) => join(STRUCTURE_HOME, name, file);
const mount = (hostPath: string, containerPath: string, mode: 'ro' | 'rw' = 'rw'): HarnessMount =>
  ({ hostPath, containerPath, mode });
const required = (name: string, file: string): SharedFile => ({
  path: shared(name, file),
  hint: `Run: ./structure setup --harness ${name}`,
});

function sessionTimestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export const HARNESSES: Record<string, HarnessDescriptor> = {
  claude: {
    name: 'claude', displayName: 'Claude', binary: 'claude',
    autoApproveArgs: ['--dangerously-skip-permissions'],
    sharedDirName: 'claude', memoryFile: 'CLAUDE.md', perAppDirs: ['.claude'],
    containerEnv: () => ['-e', 'CLAUDE_CODE_SANDBOXED=1'],
    // Keep the baseline order, including the intervening .claude.json mount.
    mounts: ({ appDir }) => [
      mount(join(appDir, '.claude'), '/home/dev/.claude'),
      mount(`${STRUCTURE_HOME}/claude.json`, '/home/dev/.claude.json'),
      mount(`${STRUCTURE_HOME}/claude/.credentials.json`, '/home/dev/.claude/.credentials.json'),
      mount(`${STRUCTURE_HOME}/claude/settings.json`, '/structure-staging/settings.json', 'ro'),
    ],
    apiKeyEnvVars: ['ANTHROPIC_API_KEY'],
    // No settingsTargetPath: the entrypoint uses the existing sandbox env.
    loginArgs: ['auth', 'login'],
    setupMounts: () => [
      mount(shared('claude', ''), '/home/dev/.claude'),
      mount(join(STRUCTURE_HOME, 'claude.json'), '/home/dev/.claude.json'),
    ],
    defaults: () => [
      { path: shared('claude', 'settings.json'), content: JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }, null, 2) },
      { path: join(STRUCTURE_HOME, 'claude.json'), content: '{}' },
    ],
    requiredSharedFiles: () => [
      { path: shared('claude', 'settings.json'), hint: 'Run: ./structure setup' },
      { path: shared('claude', '.credentials.json'), hint: 'Claude is not authenticated. Run: ./structure setup' },
    ],
    remoteControl: (name) => {
      const sessionName = `${name}-${sessionTimestamp()}`;
      return ['--remote-control', sessionName, '-n', sessionName];
    },
  },
  codex: {
    name: 'codex', displayName: 'Codex', binary: 'codex',
    autoApproveArgs: ['--dangerously-bypass-approvals-and-sandbox'],
    sharedDirName: 'codex', memoryFile: 'AGENTS.md', perAppDirs: [],
    containerEnv: () => [],
    // An unscoped Codex descriptor must never expose the legacy shared login.
    mounts: () => { throw new Error('Codex requires an app-specific home'); },
    apiKeyEnvVars: ['OPENAI_API_KEY'],
    loginArgs: ['login', '--device-auth'],
    setupMounts: () => { throw new Error('Run: ./structure setup --harness codex <app>'); },
    defaults: () => [],
    requiredSharedFiles: () => { throw new Error('Codex requires an app-specific home'); },
  },
  opencode: {
    name: 'opencode', displayName: 'OpenCode', binary: 'opencode',
    autoApproveArgs: ['--auto'],
    sharedDirName: 'opencode', memoryFile: 'AGENTS.md', perAppDirs: [],
    containerEnv: () => [],
    mounts: () => [
      // Native /connect creates and atomically replaces auth.json. Mount its parent.
      mount(shared('opencode', ''), '/home/dev/.local/share/opencode'),
      mount(shared('opencode', 'opencode.json'), '/home/dev/.config/opencode/opencode.json', 'ro'),
    ],
    apiKeyEnvVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
    loginArgs: ['auth', 'login'],
    setupMounts: () => [
      mount(shared('opencode', ''), '/home/dev/.local/share/opencode'),
      mount(shared('opencode', 'opencode.json'), '/home/dev/.config/opencode/opencode.json', 'ro'),
    ],
    defaults: () => [{ path: shared('opencode', 'opencode.json'), content: '{}\n' }],
    requiredSharedFiles: () => [required('opencode', 'opencode.json'), {...required('opencode', 'auth.json'), optionalAtLaunch: true}],
  },
};

// Each app obtains its own login; never bootstrap it from host/shared tokens.
// Mount the directory, not auth.json: Codex can atomically replace credentials
// and all subsequent readers still see the current file. Sessions persist too.
export function harnessForApp(harness: HarnessDescriptor, appName: string): HarnessDescriptor {
  if (harness.name !== 'codex') return harness;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(appName)) {
    throw new Error('Invalid Codex app name: use letters, numbers, dots, underscores, or hyphens');
  }
  const sharedDirName = join('codex', 'apps', appName);
  const home = join(STRUCTURE_HOME, sharedDirName);
  const mounts = () => [mount(home, '/home/dev/.codex')];
  return {
    ...harness, sharedDirName,
    containerEnv: () => ['-e', 'CODEX_HOME=/home/dev/.codex'],
    mounts, setupMounts: mounts,
    defaults: () => [{ path: join(home, 'config.toml'), content: 'model = "gpt-6-astra"\ncli_auth_credentials_store = "file"\n' }],
    requiredSharedFiles: () => ['config.toml', 'auth.json'].map(file => ({
      path: join(home, file),
      optionalAtLaunch: file === 'auth.json',
      hint: `Run: ./structure setup --harness codex ${appName}. Each app needs its own login; legacy shared credentials are not reused.`,
    })),
  };
}

export function getHarness(name: string): HarnessDescriptor {
  if (!Object.hasOwn(HARNESSES, name)) {
    throw new Error(`Unknown harness '${name}'. Choose: ${Object.keys(HARNESSES).join(', ')}`);
  }
  return HARNESSES[name];
}

// Seed only missing defaults, including when setup runs before init.
export async function seedHarnessFiles(harness: HarnessDescriptor): Promise<void> {
  await mkdir(join(STRUCTURE_HOME, harness.sharedDirName), { recursive: true, mode: 0o700 });
  for (const file of harness.defaults()) {
    try {
      await writeFile(file.path, file.content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await stat(file.path)).isFile()) {
        throw new Error(`${file.path} is not a regular file. Remove the invalid path and re-run setup --harness ${harness.name}.`);
      }
    }
  }
}
