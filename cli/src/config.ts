import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export const STRUCTURE_HOME = process.env.STRUCTURE_HOME || join(homedir(), '.structure');

// Expand a leading ~ to the user's home directory. Node's fs and Docker do not
// perform shell-style tilde expansion, so paths like "~/code/apps" must be
// resolved here before they are handed to either.
function expandTilde(p: string): string {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export interface Config {
  apps_dir: string;
  libs_dir: string;
  docker_image: string;
  ngrok_domain?: string;
  remote_control: boolean;
  cloudflare?: Record<string, unknown>;
  developer_name: string;
}

export interface Secrets {
  ngrok: {
    authtoken: string;
    password: string;
  };
}

// Coerce bare `true`/`false` to booleans; leave everything else as a string.
function coerceScalar(value: string): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

export function parseYaml(content: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let currentSection: string | null = null;

  for (const line of content.split('\n')) {
    // Skip empty lines and comments
    if (!line.trim() || line.trim().startsWith('#')) continue;

    // Check for section (key with nested values)
    const sectionMatch = line.match(/^(\w+):$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      result[currentSection] = {};
      continue;
    }

    // Check for nested key-value (indented)
    const nestedMatch = line.match(/^\s+(\w+):\s*(.+)$/);
    if (nestedMatch && currentSection) {
      const [, key, value] = nestedMatch;
      (result[currentSection] as Record<string, unknown>)[key] = coerceScalar(value.trim());
      continue;
    }

    // Top-level key-value
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match) {
      currentSection = null;
      const [, key, value] = match;
      result[key] = coerceScalar(value.trim());
    }
  }

  return result;
}

export function loadConfig(): Config {
  const configPath = join(STRUCTURE_HOME, 'config.yaml');

  if (!existsSync(configPath)) {
    console.error('Error: ~/.structure/config.yaml not found');
    console.error('Run: ./structure init');
    process.exit(1);
  }

  const parsed = parseYaml(readFileSync(configPath, 'utf-8'));

  const config: Config = {
    developer_name: developerName(parsed.developer_name),
    apps_dir: expandTilde(parsed.apps_dir as string),
    libs_dir: expandTilde(parsed.libs_dir as string),
    docker_image: (parsed.docker_image as string) || 'structure:latest',
    ngrok_domain: parsed.ngrok_domain as string | undefined,
    // Remote sessions are on by default; only an explicit `remote_control: false`
    // (parsed to the boolean false) disables them.
    remote_control: parsed.remote_control !== false,
    cloudflare: parsed.cloudflare as Record<string, unknown> | undefined,
  };

  if (!config.apps_dir || !config.libs_dir) {
    console.error('Error: apps_dir and libs_dir must be set in ~/.structure/config.yaml');
    process.exit(1);
  }

  return config;
}

export function loadSecrets(): Secrets {
  const secretsPath = join(STRUCTURE_HOME, 'secrets.yaml');

  if (!existsSync(secretsPath)) {
    console.error('Error: ~/.structure/secrets.yaml not found');
    console.error('Create it with:');
    console.error(`
ngrok:
  authtoken: your-ngrok-authtoken
  password: your-basic-auth-password
`);
    process.exit(1);
  }

  const parsed = parseYaml(readFileSync(secretsPath, 'utf-8'));
  const ngrok = parsed.ngrok as Record<string, string> | undefined;

  if (!ngrok?.authtoken || !ngrok?.password) {
    console.error('Error: ngrok.authtoken and ngrok.password must be set in ~/.structure/secrets.yaml');
    process.exit(1);
  }

  return {
    ngrok: {
      authtoken: ngrok.authtoken,
      password: ngrok.password,
    },
  };
}

export interface MailboxConfig {
  developer_name: string;
  telegram?: { bot_token: string; chat_id: string };
}

function developerName(value: unknown): string {
  if (value === undefined) return 'Developer';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\x00-\x1f\x7f-\x9f]/.test(value))
    throw new Error('developer_name must be a name of 1 to 80 characters');
  return value.trim();
}

export function loadMailboxConfig(config: Config): MailboxConfig {
  const path = join(STRUCTURE_HOME, 'secrets.yaml');
  const telegram = existsSync(path) ? parseYaml(readFileSync(path, 'utf8')).telegram as Record<string, unknown> | undefined : undefined;
  const result: MailboxConfig = { developer_name: config.developer_name };
  if (telegram?.bot_token || telegram?.chat_id) {
    if (typeof telegram.bot_token !== 'string' || !/^\d+:[A-Za-z0-9_-]+$/.test(telegram.bot_token) ||
        typeof telegram.chat_id !== 'string' || !/^(?:-?\d+|@[A-Za-z0-9_]+)$/.test(telegram.chat_id))
      throw new Error('Set both telegram.bot_token and telegram.chat_id in secrets.yaml');
    result.telegram = { bot_token: telegram.bot_token, chat_id: telegram.chat_id };
  }
  return result;
}
