import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = await mkdtemp('/tmp/structure container smoke-');
process.env.TMPDIR = root;
process.env.STRUCTURE_HOME = root;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
const {HARNESSES, harnessForApp, seedHarnessFiles} = await import(repo + '/cli/src/harness.ts');
const {buildDockerArgs, ensureAppDirs, generateWorkspaceFiles} = await import(repo + '/cli/src/docker.ts');
for (const image of ['structure:latest', 'structure:debian']) {
  for (const base of Object.values(HARNESSES)) {
    const name = `smoke-${base.name}-${image.endsWith('debian') ? 'debian' : 'alpine'}-${process.pid}`;
    const harness = harnessForApp(base, name);
    await seedHarnessFiles(harness);
    const file = harness.name === 'claude' ? '.credentials.json' : 'auth.json';
    if (harness.name === 'claude') await writeFile(join(root, harness.sharedDirName, file), '{}');
    else await rm(join(root, harness.sharedDirName, file), {force:true});
    const app = join(root, name);
    await mkdir(app);
    await writeFile(join(app, '.structure'), '{}');
    await ensureAppDirs(app, harness);
    const workspace = await generateWorkspaceFiles(name, [], {developer_name: 'Smoke Test'});
    const args = buildDockerArgs(name, app, [], root, workspace, 0, image, false, harness);
    args.splice(1, 0, '--network', 'none');
    const auth = harness.name === 'claude' ? '/home/dev/.claude/.credentials.json' : harness.name === 'codex' ? '/home/dev/.codex/auth.json' : '/home/dev/.local/share/opencode/auth.json';
    // Real entrypoint, PostgreSQL startup, dev UID remap, CLI parser, and writable
    // shared file. Synthetic values only; no provider request is made.
    const script = `const fs=require('fs'),cp=require('child_process');
      if (process.getuid() !== ${process.getuid()} || process.getgid() !== ${process.getgid()}) throw Error('UID/GID mismatch');
      if (JSON.parse(fs.readFileSync('/structure-staging/mailbox.json')).developer_name !== 'Smoke Test') throw Error('Private config unreadable');
      fs.writeFileSync('container-output', 'saved');
      cp.execFileSync('${harness.binary}', ${JSON.stringify([...harness.autoApproveArgs,'--version'])}, {stdio:'inherit'});
      ${harness.name === 'codex' ? `cp.execFileSync('codex', ['login','--with-api-key'], {input:'sk-structure-synthetic-test\\n', stdio:['pipe','pipe','pipe']}); if(JSON.parse(fs.readFileSync('${auth}', 'utf8')).OPENAI_API_KEY !== 'sk-structure-synthetic-test') throw Error('login did not update app auth');` : ''}
      ${harness.name === 'codex' ? `
        const config = '/home/dev/.codex/config.toml';
        const original = fs.readFileSync(config, 'utf8');
        const trust = '\\n[projects."/app/apps/structure-landing"]\\ntrust_level = "trusted"\\n';
        fs.writeFileSync(config + '.tmp', original + trust);
        fs.renameSync(config + '.tmp', config);
        cp.execFileSync('codex', ['features', 'enable', 'shell_snapshot'], {stdio:'pipe'});
        if (!fs.readFileSync(config, 'utf8').includes('structure-landing')) throw Error('trust not persisted');
      ` : ''}
      ${harness.name === 'claude' ? `fs.writeFileSync('${auth}', JSON.stringify({smoke:true}));` : `fs.writeFileSync('${auth}.tmp', JSON.stringify({smoke:true})); fs.renameSync('${auth}.tmp', '${auth}');`}
      ${harness.name === 'claude' ? "if (!fs.existsSync('/home/dev/.claude/settings.json')) throw Error('settings missing');" : ''}
      console.log('SMOKE_OK');`;
    const result = spawnSync('docker', [...args, 'node', '-e', script], {encoding:'utf8', timeout:120000});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /SMOKE_OK/);
    assert.equal(await readFile(join(app, 'container-output'), 'utf8'), 'saved');
    assert.equal(JSON.parse(await readFile(join(root, harness.sharedDirName, file), 'utf8')).smoke, true);
    if (harness.name === 'codex') assert.match(await readFile(join(root, harness.sharedDirName, 'config.toml'), 'utf8'), /structure-landing/);
    console.log(`${image} ${harness.name}: launch, UID, credential writes and persistent config passed`);
  }
}

// Exercise the actual regression with live mounts and no network. A separate
// app and legacy shared file must stay unchanged through rotation and logout.
for (const image of ['structure:latest', 'structure:debian']) {
  const name = `auth-rotation-${image.endsWith('debian') ? 'debian' : 'alpine'}-${process.pid}`;
  const harness = harnessForApp(HARNESSES.codex, name);
  const sibling = harnessForApp(HARNESSES.codex, name + '-other');
  await seedHarnessFiles(harness);
  await seedHarnessFiles(sibling);
  const home = join(root, harness.sharedDirName);
  const siblingAuth = join(root, sibling.sharedDirName, 'auth.json');
  const legacyAuth = join(root, 'codex/auth.json');
  await writeFile(join(home, 'auth.json'), '{"version":"initial"}');
  await writeFile(siblingAuth, '{"version":"other-app"}');
  await writeFile(legacyAuth, '{"version":"legacy-shared"}');
  const app = join(root, name);
  await mkdir(app);
  await writeFile(join(app, '.structure'), '{}');
  await ensureAppDirs(app, harness);
  const args = buildDockerArgs(name, app, [], root, await generateWorkspaceFiles(name, []), 0, image, false, harness);
  args.splice(1, 0, '-d', '--network', 'none');
  const container = `structure-${name}`;
  function docker(args, options = {}) {
    const result = spawnSync('docker', args, {encoding:'utf8', timeout:30000, ...options});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }
  function inside(script) {
    return docker(['exec', '--user', 'dev', container, 'node', '-e', script]);
  }
  let started;
  try {
    started = docker([...args, 'node', '-e', 'setInterval(() => {}, 1000)']);
    // Wait for the real entrypoint to finish UID remapping/initialization.
    docker(['exec', container, 'sh', '-c', 'for i in $(seq 1 20); do pgrep -f "^node -e setInterval" >/dev/null && exit 0; sleep 1; done; exit 1']);
    const before = await stat(join(home, 'auth.json'));
    await writeFile(join(home, 'auth.next'), '{"version":"host-replaced"}');
    await rename(join(home, 'auth.next'), join(home, 'auth.json'));
    assert.notEqual((await stat(join(home, 'auth.json'))).ino, before.ino);
    assert.equal(inside("process.stdout.write(JSON.parse(require('fs').readFileSync('/home/dev/.codex/auth.json')).version)"), 'host-replaced');
    inside("const fs=require('fs');fs.writeFileSync('/home/dev/.codex/auth.next',JSON.stringify({version:'container-replaced'}));fs.renameSync('/home/dev/.codex/auth.next','/home/dev/.codex/auth.json');fs.mkdirSync('/home/dev/.codex/sessions',{recursive:true});fs.writeFileSync('/home/dev/.codex/sessions/fixture.jsonl','history-marker');");
    assert.equal(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')).version, 'container-replaced');
    // This is a synthetic API key with network physically disabled.
    docker(['exec', '-i', '--user', 'dev', container, 'codex', 'login', '--with-api-key'], {input:'sk-structure-synthetic-test\n'});
    assert.equal(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')).OPENAI_API_KEY, 'sk-structure-synthetic-test');
    docker(['exec', '--user', 'dev', container, 'codex', 'logout']);
    await assert.rejects(readFile(join(home, 'auth.json')), {code:'ENOENT'});
    assert.equal(await readFile(siblingAuth, 'utf8'), '{"version":"other-app"}');
    assert.equal(await readFile(legacyAuth, 'utf8'), '{"version":"legacy-shared"}');
    const conflict = spawnSync('docker', ['run', '--rm', '--network', 'none', '--name', container, '--entrypoint', 'node', image, '-e', 'process.exit(0)'], {encoding:'utf8', timeout:30000});
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /already in use/);
  } finally {
    if (started) spawnSync('docker', ['rm', '-f', started.trim()], {stdio:'ignore', timeout:30000});
  }
  const mounts = harness.setupMounts().flatMap(m => ['-v', `${m.hostPath}:${m.containerPath}:${m.mode}`]);
  assert.equal(docker(['run', '--rm', '--network', 'none', '--entrypoint', 'node', ...mounts, image, '-e', "process.stdout.write(require('fs').readFileSync('/home/dev/.codex/sessions/fixture.jsonl','utf8'))"]), 'history-marker');
  console.log(`${image}: atomic replacement both ways, isolated login/logout, container ownership, and history after recreation passed`);
}
await rm(root, {recursive:true, force:true});
