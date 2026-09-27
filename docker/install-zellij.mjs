// Pinned upstream musl binaries run in both images; hashes are release digests.
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const version = '0.45.1';
const releases = {
  x64: ['x86_64', 'd7bda1e18c30a688833ae7627f1d6a253bbba5349a4bc48e4f0ec008aaf75ed1'],
  arm64: ['aarch64', '7c0725cd433299eaf171d673df3b8e7ceceae1b06f8265ba552ff3b9c3c82ea0'],
};
const release = releases[process.arch];
if (!release) throw new Error(`Unsupported Zellij architecture: ${process.arch}`);
const dir = mkdtempSync(join(tmpdir(), 'structure-zellij-install-'));
try {
  const response = await fetch(`https://github.com/zellij-org/zellij/releases/download/v${version}/zellij-no-web-${release[0]}-unknown-linux-musl.tar.gz`, {signal:AbortSignal.timeout(120000)});
  if (!response.ok) throw new Error(`Zellij download failed: ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== release[1]) throw new Error('Zellij checksum mismatch');
  const file = join(dir, 'zellij.tar.gz');
  writeFileSync(file, archive);
  const destination = process.argv[2] || '/usr/local/bin';
  mkdirSync(destination, {recursive:true});
  execFileSync('tar', ['-xzf', file, '-C', destination, 'zellij']);
  chmodSync(join(destination, 'zellij'), 0o755);
  execFileSync(join(destination, 'zellij'), ['--version'], {stdio:'inherit'});
} finally { rmSync(dir, {recursive:true, force:true}); }
