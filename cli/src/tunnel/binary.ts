import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Official release asset digests, pinned together with the connector version.
export const CONNECTOR_VERSION = '2026.8.3';
export const RELEASES:Record<string, {asset:string; sha256:string}> = {
  'linux-x64':{asset:'cloudflared-linux-amd64', sha256:'f29324fe934d1e100617484c78deef803c4dc2cd351d645bbde42e96b4fccc5e'},
  'linux-arm64':{asset:'cloudflared-linux-arm64', sha256:'4bcfd35521a7cbc545ebfd5d57334a71ee180e2a64874981f374c81472118391'},
  'darwin-x64':{asset:'cloudflared-darwin-amd64.tgz', sha256:'61e1316266a00fd70ce40da011d612badc805367fb65293dd1925f938f704c99'},
  'darwin-arm64':{asset:'cloudflared-darwin-arm64.tgz', sha256:'40c9144d86df8937c5b43293a1f7d2d2107029aa74725023dd46b1b27154352f'},
};

export function verifiedExecutable(data:Buffer, release:{asset:string; sha256:string}): Buffer {
  if (createHash('sha256').update(data).digest('hex') !== release.sha256) throw new Error('cloudflared download checksum mismatch. Nothing was installed.');
  if (!release.asset.endsWith('.tgz')) return data;
  // Read only the expected regular file from the verified tarball. No shell tar,
  // symlink extraction, or archive paths are written to the filesystem.
  const tar = gunzipSync(data, {maxOutputLength:150 * 1024 * 1024});
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString().split('\0')[0];
    if (!name) break;
    const size = parseInt(tar.subarray(offset + 124, offset + 136).toString().replace(/\0/g, '').trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) break;
    const type = tar[offset + 156];
    if (['cloudflared', './cloudflared'].includes(name) && (type === 0 || type === 48)) return tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('Official cloudflared archive does not contain the expected executable.');
}

export async function ensureBinary(home:string, download:boolean, signal?:AbortSignal): Promise<string> {
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (!release) throw new Error(`Automatic cloudflared installation supports Linux/macOS x64 and arm64; unsupported platform: ${process.platform}/${process.arch}.`);
  const directory = join(home, 'bin', CONNECTOR_VERSION);
  const archive = join(directory, release.asset);
  let data:Buffer;
  try { data = await readFile(archive); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!download) throw new Error('cloudflared is not installed for this platform/version. Run structure tunnel setup.');
    console.log(`Downloading cloudflared ${CONNECTOR_VERSION} for ${process.platform}/${process.arch}…`);
    const response = await fetch(`https://github.com/cloudflare/cloudflared/releases/download/${CONNECTOR_VERSION}/${release.asset}`, {
      signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`cloudflared download failed (HTTP ${response.status}).`);
    data = Buffer.from(await response.arrayBuffer());
  }
  const executable = verifiedExecutable(data, release);
  await mkdir(directory, {recursive:true, mode:0o700});
  // Preserve the verified archive so start can validate the binary offline.
  const temporary = `${archive}.${process.pid}.tmp`;
  try { await writeFile(temporary, data, {mode:0o600}); await rename(temporary, archive); }
  finally { await rm(temporary, {force:true}); }
  const path = join(directory, 'cloudflared');
  const staged = `${path}.${process.pid}.tmp`;
  try { await writeFile(staged, executable, {mode:0o700}); await rename(staged, path); }
  finally { await rm(staged, {force:true}); }
  return path;
}
