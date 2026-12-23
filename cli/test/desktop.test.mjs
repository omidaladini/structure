import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {register} from 'tsx/esm/api';
register();
const {dockerEnv, hostUserEnv, runDockerCapture} = await import('../src/docker.ts');
const {matchesProjectRoot} = await import('../src/mcp/source.ts');

test('Desktop maps private files to the host user without Linux recursive ownership changes', () => {
  const identity = ['-e', `HOST_UID=${process.getuid()}`, '-e', `HOST_GID=${process.getgid()}`];
  assert.deepEqual(hostUserEnv('linux'), identity);
  assert.deepEqual(hostUserEnv('darwin'), [...identity, '-e', 'STRUCTURE_DOCKER_DESKTOP=1']);
});

test('Docker PATH supports app bundles without adding the working directory', async () => {
  assert.equal(dockerEnv('docker').PATH, process.env.PATH);
  const dir = '/Users/Test User/Applications/Docker.app/Contents/Resources/bin';
  assert(dockerEnv(dir + '/docker').PATH.split(':').includes(dir));
  const result = await runDockerCapture('/nonexistent/structure-test/docker', ['info']);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /Docker CLI missing/);
});

test('project ownership accepts only exact paths or macOS system aliases', () => {
  for (const path of ['/tmp/apps/a', '/var/folders/test/a']) {
    assert(matchesProjectRoot(path, path, 'linux'));
    assert(matchesProjectRoot(path, '/private' + path, 'darwin'));
    assert(!matchesProjectRoot(path, '/private' + path, 'linux'));
    assert(!matchesProjectRoot(path + 'b', '/private' + path, 'darwin'));
  }
  assert(!matchesProjectRoot('/Users/test/a', '/private/Users/test/a', 'darwin'));
});

test('the launcher accepts a temporary directory longer than a Unix socket path', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'structure temp ' + 'x'.repeat(104)));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const cli = resolve(import.meta.dirname, '../../structure');
  const result = spawnSync(cli, [], {cwd:temp, env:{...process.env, TMPDIR:temp}, encoding:'utf8', timeout:15000});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/);
});
