import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ProjectAccess } from './config.js';

export const accessMode = z.enum(['read-only', 'collaborator', 'disabled']);
export type AccessMode = z.infer<typeof accessMode>;

// Discovery rewrites mcp.json. Keep operator decisions separate, atomically
// replace one project at a time and never transfer a grant to a new audience.
export async function readMode(directory: string, project: ProjectAccess): Promise<AccessMode> {
  const file = join(directory, 'access', project.hostname + '.json');
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.audience !== project.audience) return 'disabled';
    return accessMode.parse(saved.mode);
  } catch (error: any) {
    if (error.code === 'ENOENT') return 'read-only';
    throw new Error('Cannot read MCP access settings for ' + project.hostname);
  }
}

export async function writeMode(directory: string, project: ProjectAccess, mode: AccessMode) {
  const folder = join(directory, 'access');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, project.hostname + '.json');
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify({ audience: project.audience, mode: accessMode.parse(mode) }) + '\n', { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
