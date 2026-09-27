import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { parseYaml, STRUCTURE_HOME, type Config } from '../config.js';

export interface TunnelConfig {
  domain: string;
  zone: string;
  emails: string[];
  providerId?: string;
  name: string;
}

export const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const CONFIG_EXAMPLE = `cloudflare:
  zone: example.com
  domain: app.example.com
  allowed_emails: developer@example.com
`;

export function tunnelConfig(config: Config): TunnelConfig {
  const raw = config.cloudflare;
  if (!raw) throw new Error(`Add this global section to ~/.structure/config.yaml first:\n\n${CONFIG_EXAMPLE}`);
  const domain = String(raw.domain ?? '').toLowerCase();
  const zone = String(raw.zone ?? '').toLowerCase();
  for (const value of [domain, zone]) {
    if (value.length > 240 || value.split('.').length < 2 || !value.split('.').every(s => DNS_LABEL.test(s))) {
      throw new Error('cloudflare.zone and cloudflare.domain must be DNS names, without https:// or wildcards.');
    }
  }
  if (!domain.endsWith(`.${zone}`)) throw new Error('cloudflare.domain must be a subdomain of cloudflare.zone.');
  const emails = [...new Set(String(raw.allowed_emails ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))].sort();
  if (!emails.length || emails.some(s => !/^[^\s@,*]+@[^\s@,*]+\.[^\s@,*]+$/.test(s))) {
    throw new Error('cloudflare.allowed_emails must contain explicit email addresses, separated by commas.');
  }
  const providerId = raw.identity_provider_id ? String(raw.identity_provider_id) : undefined;
  if (providerId && !/^[a-zA-Z0-9-]+$/.test(providerId)) throw new Error('Invalid cloudflare.identity_provider_id.');
  const machine = createHash('sha256').update(`${hostname()}:${STRUCTURE_HOME}`).digest('hex').slice(0, 10);
  return {domain, zone, emails, providerId, name: `structure-${machine}`};
}

export async function apiToken(): Promise<string> {
  let token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    try {
      const parsed = parseYaml(await readFile(join(STRUCTURE_HOME, 'secrets.yaml'), 'utf8'));
      token = (parsed.cloudflare as Record<string, string> | undefined)?.api_token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!token || /\s/.test(token)) throw new Error('Set CLOUDFLARE_API_TOKEN or cloudflare.api_token in ~/.structure/secrets.yaml.');
  return token;
}
