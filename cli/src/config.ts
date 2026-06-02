import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export const STRUCTURE_HOME = join(homedir(), '.structure');

export interface Config {
  apps_dir: string;
  libs_dir: string;
  docker_image: string;
  ngrok_domain?: string;
}

export interface Secrets {
  ngrok: {
    authtoken: string;
    password: string;
  };
}

function parseYaml(content: string): Record<string, unknown> {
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
      (result[currentSection] as Record<string, string>)[key] = value.trim();
      continue;
    }

    // Top-level key-value
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match) {
      currentSection = null;
      const [, key, value] = match;
      result[key] = value.trim();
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
    apps_dir: parsed.apps_dir as string,
    libs_dir: parsed.libs_dir as string,
    docker_image: (parsed.docker_image as string) || 'structure:latest',
    ngrok_domain: parsed.ngrok_domain as string | undefined,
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
