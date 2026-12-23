import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import ts from 'typescript';

const repo = resolve(import.meta.dirname, '../..');
const loader = join(repo, 'cli/node_modules/tsx/dist/loader.mjs');

// Capture the actual command passed to spawn, including remote-control flags.
// Importing after syncBuiltinESMExports gives both implementations the same mock.
const runner = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
const OriginalDate = Date;
globalThis.Date = class extends OriginalDate {
  constructor(...args) { super(...(args.length ? args : ['2026-09-08T12:34:00Z'])); }
};
let startedEnv;
cp.execFileSync = (binary, args) => {
  if (args?.[0] === 'inspect' && startedEnv) return JSON.stringify([{State:{Running:true},Config:{Labels:{'structure.runtime':'web-v1'},Env:startedEnv}}]);
  throw new Error('No running test container');
};
cp.spawn = (binary, args) => {
  if(args[0]==='run' && args.includes('structure.runtime=web-v1')) startedEnv=args.filter((arg,index)=>args[index-1]==='-e');
  console.log('ARGV:' + JSON.stringify(args));
  const child = new EventEmitter();
  queueMicrotask(() => child.emit('close', Number(process.env.TEST_EXIT ?? 0)));
  return child;
};
cp.execSync = (cmd) => { if (cmd.includes('--version')) return ''; throw new Error('No running test container'); };
syncBuiltinESMExports();
const module = await import(process.env.TEST_MODULE);
const args = JSON.parse(process.env.TEST_ARGS ?? '[]');
if (process.env.TEST_EXPORT === 'setup') {
  const { HARNESSES } = await import(process.env.TEST_HARNESSES);
  await module.setup(HARNESSES[process.env.TEST_HARNESS], process.env.TEST_APP);
} else await module[process.env.TEST_EXPORT]('sample', ...args);
`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'structure-harness-test-'));
  await mkdir(join(root, 'apps/sample'), { recursive: true });
  await mkdir(join(root, 'libs/shared'), { recursive: true });
  await mkdir(join(root, 'tmp-custom'));
  await writeFile(join(root, 'apps/sample/run.sh'), '#!/bin/sh\necho test\n');
  await writeFile(join(root, 'apps/sample/.structure'), JSON.stringify({libs:{shared:'read'}, image:'structure:debian'}));
  for (const name of ['claude', 'codex', 'opencode']) await mkdir(join(root, name));
  for (const file of ['claude.json', 'claude/settings.json', 'claude/.credentials.json', 'codex/auth.json', 'opencode/auth.json', 'opencode/opencode.json']) {
    await writeFile(join(root, file), '{}');
  }
  await mkdir(join(root, 'codex/apps/sample'), {recursive:true});
  await writeFile(join(root, 'codex/apps/sample/auth.json'), '{}');
  await writeFile(join(root, 'codex/apps/sample/config.toml'), 'cli_auth_credentials_store = "file"\n');
  await writeFile(join(root, 'runner.mjs'), runner);
  return root;
}
async function config(root, remote = true) {
  await writeFile(join(root, 'config.yaml'), `apps_dir: ${root}/apps\nlibs_dir: ${root}/libs\nremote_control: ${remote}\n`);
}
function capture(root, module, name, args = [], extra = {}) {
  const result = spawnSync(process.execPath, ['--import', loader, join(root, 'runner.mjs')], {
    encoding: 'utf8',
    env: {...process.env, STRUCTURE_HOME: root, TZ:'UTC', TMPDIR:'/tmp',
      ANTHROPIC_API_KEY:'test-anthropic-key', OPENAI_API_KEY:'test-openai-key',
      TEST_MODULE:module, TEST_EXPORT:name, TEST_ARGS:JSON.stringify(args),
      TEST_HARNESSES:join(repo, 'cli/src/harness.ts'), ...extra},
  });
  const line = result.stdout.split('\n').find(l => l.startsWith('ARGV:'));
  return {...result, argv: line ? JSON.parse(line.slice(5)) : undefined};
}

test('Claude --once preserves baseline argv apart from batch TTY allocation and mailbox config', async () => {
  const root = await fixture();
  try {
    const baseline = join(root, 'baseline');
    await mkdir(join(baseline, 'commands'), {recursive:true});
    await writeFile(join(baseline, 'package.json'), '{"type":"module"}');
    for (const file of ['config', 'docker', 'commands/claude']) {
      const source = execFileSync('git', ['show', `c0d474c:cli/src/${file}.ts`], {cwd:repo, encoding:'utf8'});
      const output = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext}}).outputText;
      await writeFile(join(baseline, file + '.js'), output);
    }
    for (const remote of [true, false]) {
      await config(root, remote);
      for (const args of [[], ['--resume'], ['--no-remote', '-p', 'hello'], ['--remote-control', 'chosen']]) {
        for (const env of [{}, {TMPDIR:join(root, 'tmp-custom') + '/', ANTHROPIC_API_KEY:''}]) {
          const before = capture(root, join(baseline, 'commands/claude.js'), 'claudeApp', [args], env);
          const after = capture(root, join(repo, 'cli/src/commands/claude.ts'), 'claudeApp', [['--once', ...args]], env);
          if (args.includes('-p')) { before.argv = before.argv.filter(a => a !== '-it'); before.argv.splice(1, 0, '-i'); }
          assert.equal(before.status, 0, before.stderr);
          assert.equal(after.status, 0, after.stderr);
          assert(before.argv);
          const mailEnv=after.argv.indexOf('STRUCTURE_MAIL_APP=sample');
          assert(mailEnv>0);
          after.argv.splice(mailEnv-1,2);
          const mailboxMount = after.argv.findIndex(a => a.endsWith(':/structure-staging/mailbox.json:ro'));
          assert(mailboxMount > 0);
          const mailboxFile = after.argv[mailboxMount].split(':')[0];
          assert.deepEqual(JSON.parse(await readFile(mailboxFile, 'utf8')), { developer_name: 'Developer' });
          after.argv.splice(mailboxMount - 1, 2);
          await rm(dirname(mailboxFile), { recursive: true });
          if (process.platform === 'darwin') {
            const start = after.argv.indexOf(`HOST_UID=${process.getuid()}`) - 1;
            assert(start > 0);
            assert.deepEqual(after.argv.splice(start, 6), [
              '-e', `HOST_UID=${process.getuid()}`, '-e', `HOST_GID=${process.getgid()}`, '-e', 'STRUCTURE_DOCKER_DESKTOP=1',
            ]);
          }
          assert.deepEqual(after.argv, before.argv);
        }
      }
    }
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('new harness launches isolate mounts, preserve passthrough, and omit remote injection', async () => {
  const root = await fixture();
  try {
    await config(root);
    for (const [name, flag] of [
      ['codex', '--dangerously-bypass-approvals-and-sandbox'],
      ['opencode', '--auto'],
    ]) {
      const result = capture(root, join(repo, `cli/src/commands/${name}.ts`), name + 'App', [['--no-remote', '--version']]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.argv.slice(-4), [name, flag, '--no-remote', '--version']);
      assert(result.argv.includes(name === 'codex' ? `${root}/codex/apps/sample:/home/dev/.codex:rw` : `${root}/${name}:/home/dev/.local/share/opencode:rw`));
      if (name === 'codex') assert(!result.argv.some(a => a.includes('/auth.json:')));
      assert(!result.argv.some(a => a.includes('.claude') || a.includes('CLAUDE_CODE') || a === '--remote-control'));
    }
    for (const [name, args] of [['shell', []], ['run', []], ['exec', ['echo hello']]]) {
      const result = capture(root, join(repo, `cli/src/commands/${name}.ts`), name + 'App', args);
      assert.equal(result.status, 0, result.stderr);
      assert(!result.argv.some(a => /auth.json|credentials.json|\.claude|OPENAI_API_KEY|ANTHROPIC_API_KEY/.test(a)));
    }
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('setup selects login and shared mounts, verifies files, and preserves failure status', async () => {
  const root = await fixture();
  try {
    for (const [name, login] of [['claude', ['claude','auth','login']], ['codex', ['codex','login','--device-auth']], ['opencode', ['opencode','auth','login']]]) {
      const result = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_HARNESS:name, ...(name === 'codex' ? {TEST_APP:'sample'} : {})});
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.argv.slice(-login.length), login);
      assert(result.argv.some(a => a.startsWith(`${root}/${name}${name === 'codex' ? '/apps/sample' : ''}:`) && a.endsWith(':rw')));
    }
    await rm(join(root, 'codex/apps/sample/config.toml'));
    const seeded = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_APP:'sample', TEST_HARNESS:'codex'});
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.match(await readFile(join(root, 'codex/apps/sample/config.toml'), 'utf8'), /cli_auth_credentials_store = "file"/);
    assert.match(await readFile(join(root, 'codex/apps/sample/config.toml'), 'utf8'), /^model = "gpt-6-astra"/);
    await writeFile(join(root, 'codex/apps/sample/config.toml'), '# keep my settings\n');
    const preserved = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_APP:'sample', TEST_HARNESS:'codex'});
    assert.equal(preserved.status, 0, preserved.stderr);
    assert.equal(await readFile(join(root, 'codex/apps/sample/config.toml'), 'utf8'), '# keep my settings\n');
    const failed = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_APP:'sample', TEST_HARNESS:'codex', TEST_EXIT:'7'});
    assert.equal(failed.status, 7);
    await config(root);
    await rm(join(root, 'codex/apps/sample/auth.json'));
    const missing = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp');
    assert.equal(missing.status, 0, missing.stderr);
    assert(missing.argv.includes(`${root}/codex/apps/sample:/home/dev/.codex:rw`));
    await assert.rejects(readFile(join(root, 'codex/apps/sample/auth.json')), {code:'ENOENT'});
    await mkdir(join(root, 'codex/apps/sample/auth.json'));
    const directory = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp');
    assert.equal(directory.status, 1);
    assert.match(directory.stderr, /not a regular file/);
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('new app has one memory file and setup argument errors fail before Docker', async () => {
  const root = await fixture();
  try {
    await config(root);
    const result = spawnSync(process.execPath, ['--import', loader, join(repo, 'cli/src/index.ts'), 'new', 'fresh'], {encoding:'utf8', env:{...process.env, STRUCTURE_HOME:root}});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readlink(join(root, 'apps/fresh/CLAUDE.md')), 'AGENTS.md');
    assert.match(await readFile(join(root, 'apps/fresh/AGENTS.md'), 'utf8'), /# fresh/);
    const ignored = (await readFile(join(root, 'apps/fresh/.gitignore'), 'utf8')).split('\n');
    for (const entry of ['.env', '.env.*', '!.env.example', 'secrets.yaml', '*.key', '*.pem']) assert(ignored.includes(entry));
    assert.doesNotMatch(await readFile(join(root, 'apps/fresh/run.sh'), 'utf8'), /^\.\/setup\.sh$/m);
    for (const args of [['--harness'], ['--harness', 'unknown'], ['--harness', 'toString'], ['--bogus']]) {
      const result = spawnSync(process.execPath, ['--import', loader, join(repo, 'cli/src/index.ts'), 'setup', ...args], {encoding:'utf8', env:{...process.env, STRUCTURE_HOME:root}});
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Usage:|Unknown harness/);
    }
  } finally { await rm(root, {recursive:true, force:true}); }
});


test('interactive launches mount configured harnesses and return through the launcher', async () => {
  const root = await fixture();
  try {
    await config(root);
    const result = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp', [['--model', 'example']]);
    assert.equal(result.status, 0, result.stderr);
    assert(result.argv.includes('--init'));
    assert.deepEqual(result.argv.slice(-2), ['node', '/usr/local/lib/structure/mail/dist/persistent.mjs']);
    assert(result.argv.includes('-d'));
    assert(!result.argv.includes('--rm'));
    assert(result.argv.some(a => /^127\.0\.0\.1:18[0-9]{3}:4546$/.test(a)));
    const value = result.argv.find(a => a.startsWith('STRUCTURE_LAUNCHER_CONFIG='));
    const menu = JSON.parse(value.slice(value.indexOf('=') + 1));
    assert.deepEqual(menu.initial, ['codex', '--dangerously-bypass-approvals-and-sandbox', '--model', 'example']);
    assert.equal(menu.entries.filter(e => e.command).length, 3);
    for (const name of ['claude', 'codex', 'opencode']) assert(result.argv.some(a => a.includes(root + '/' + name)));
    await rm(join(root, 'opencode/auth.json'));
    const partial = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp');
    assert.equal(partial.status, 0, partial.stderr);
    const partialMenu = JSON.parse(partial.argv.find(a => a.startsWith('STRUCTURE_LAUNCHER_CONFIG=')).split('=').slice(1).join('='));
    assert.deepEqual(partialMenu.entries.find(e => e.name === 'opencode').command, ['opencode', '--auto']);
    assert(partial.argv.includes(`${root}/opencode:/home/dev/.local/share/opencode:rw`));
    await assert.rejects(readFile(join(root, 'opencode/auth.json')), {code:'ENOENT'});
    assert(!partial.argv.some(a => a.includes('/opencode/auth.json:')));
  } finally { await rm(root, {recursive:true, force:true}); }
});


test('Codex never falls back to shared auth and setup must reserve the app container', async () => {
  const root = await fixture();
  try {
    await config(root);
    await writeFile(join(root, 'codex/auth.json'), '{"legacy":"must not be used"}');
    const setup = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_HARNESS:'codex', TEST_APP:'sample'});
    assert.equal(setup.status, 0, setup.stderr);
    assert.equal(setup.argv[setup.argv.indexOf('--name') + 1], 'structure-sample');
    assert(setup.argv.includes('CODEX_HOME=/home/dev/.codex'));
    const unscoped = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_HARNESS:'codex'});
    assert.notEqual(unscoped.status, 0);
    assert.equal(unscoped.argv, undefined);
    assert.match(unscoped.stderr, /independent login/);
    for (const app of ['../sample', '/tmp/sample', '..', 'sample:bad']) {
      const invalid = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_HARNESS:'codex', TEST_APP:app});
      assert.notEqual(invalid.status, 0);
      assert.equal(invalid.argv, undefined);
    }
    await rm(join(root, 'codex/apps/sample/auth.json'));
    const launch = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp');
    assert.equal(launch.status, 0, launch.stderr);
    assert(launch.argv.includes(`${root}/codex/apps/sample:/home/dev/.codex:rw`));
    assert(!launch.argv.includes(`${root}/codex:/home/dev/.codex:rw`));
    await assert.rejects(readFile(join(root, 'codex/apps/sample/auth.json')), {code:'ENOENT'});
    // Use Claude to open the multi-harness menu when Codex has no app login.
    const claude = capture(root, join(repo, 'cli/src/commands/claude.ts'), 'claudeApp');
    assert.equal(claude.status, 0, claude.stderr);
    const entries = JSON.parse(claude.argv.find(a => a.startsWith('STRUCTURE_LAUNCHER_CONFIG=')).slice('STRUCTURE_LAUNCHER_CONFIG='.length)).entries;
    assert.deepEqual(entries.find(e => e.name === 'codex').command, ['codex', '--dangerously-bypass-approvals-and-sandbox']);
    assert(claude.argv.includes(`${root}/codex/apps/sample:/home/dev/.codex:rw`));
    assert.equal(await readFile(join(root, 'codex/auth.json'), 'utf8'), '{"legacy":"must not be used"}');
    const other = capture(root, join(repo, 'cli/src/commands/setup.ts'), 'setup', [], {TEST_HARNESS:'codex', TEST_APP:'other'});
    assert(other.argv.includes(`${root}/codex/apps/other:/home/dev/.codex:rw`));
    assert(!other.argv.some(a => a.includes('/apps/sample:')));
    await assert.rejects(readFile(join(root, 'codex/apps/other/auth.json')), {code:'ENOENT'});
  } finally { await rm(root, {recursive:true, force:true}); }
});


test('launcher starts still over SSH, with explicit animation overrides', async () => {
  const root = await fixture();
  try {
    await config(root);
    for (const [env, expected] of [
      [{SSH_CONNECTION:'', SSH_TTY:'', STRUCTURE_ANIMATION:''},true],
      [{SSH_CONNECTION:'client 123 server 22', SSH_TTY:'', STRUCTURE_ANIMATION:''},false],
      [{SSH_CONNECTION:'', SSH_TTY:'/dev/pts/0', STRUCTURE_ANIMATION:''},false],
      [{SSH_CONNECTION:'client 123 server 22', STRUCTURE_ANIMATION:'on'},true],
      [{SSH_CONNECTION:'', SSH_TTY:'', STRUCTURE_ANIMATION:'off'},false],
    ]) {
      const result=capture(root, join(repo,'cli/src/commands/codex.ts'), 'codexApp', [], env);
      assert.equal(result.status,0,result.stderr);
      const value=result.argv.find(a=>a.startsWith('STRUCTURE_LAUNCHER_CONFIG='));
      assert.equal(JSON.parse(value.slice(value.indexOf('=')+1)).animation,expected);
    }
  } finally { await rm(root,{recursive:true,force:true}); }
});


test('fresh Codex and OpenCode homes launch without host setup, including native login commands', async () => {
  const root = await fixture();
  try {
    await config(root);
    await rm(join(root, 'codex/apps'), {recursive:true});
    await rm(join(root, 'opencode'), {recursive:true});
    for (const name of ['codex', 'opencode']) {
      for (const args of [[], name === 'codex' ? ['login', '--device-auth'] : ['auth', 'login']]) {
        const result = capture(root, join(repo, `cli/src/commands/${name}.ts`), name + 'App', [args], {OPENAI_API_KEY:'', ANTHROPIC_API_KEY:''});
        assert.equal(result.status, 0, result.stderr);
        const expected = name === 'codex' ? `${root}/codex/apps/sample:/home/dev/.codex:rw` : `${root}/opencode:/home/dev/.local/share/opencode:rw`;
        assert(result.argv.includes(expected));
        assert(!result.argv.some(a => a.includes('/auth.json:')));
        if (!args.length) {
          const menu = JSON.parse(result.argv.find(a => a.startsWith('STRUCTURE_LAUNCHER_CONFIG=')).slice('STRUCTURE_LAUNCHER_CONFIG='.length));
          assert(menu.entries.find(e => e.name === name).command);
        }
      }
    }
    await assert.rejects(readFile(join(root, 'codex/apps/sample/auth.json')), {code:'ENOENT'});
    await assert.rejects(readFile(join(root, 'opencode/auth.json')), {code:'ENOENT'});
  } finally { await rm(root, {recursive:true, force:true}); }
});


test('developer name and Telegram credentials use a private config mount, not command arguments', async () => {
  const root = await fixture();
  let mounted;
  try {
    await config(root);
    await writeFile(join(root, 'config.yaml'), (await readFile(join(root, 'config.yaml'), 'utf8')) + 'developer_name: Alex\n');
    await writeFile(join(root, 'secrets.yaml'), 'telegram:\n  bot_token: "123:secret-test-token"\n  chat_id: "-456"\n');
    const result = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp', [['--version']]);
    assert.equal(result.status, 0, result.stderr);
    const mount = result.argv.find(arg => arg.endsWith(':/structure-staging/mailbox.json:ro'));
    assert(mount);
    mounted = mount.split(':')[0];
    assert.deepEqual(JSON.parse(await readFile(mounted, 'utf8')), { developer_name: 'Alex', telegram: { bot_token: '123:secret-test-token', chat_id: '-456' } });
    assert.equal((await stat(mounted)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(mounted))).mode & 0o777, 0o700);
    assert(!JSON.stringify(result.argv).includes('secret-test-token'));
    await writeFile(join(root, 'secrets.yaml'), 'telegram:\n  bot_token: "123:secret-test-token"\n');
    const invalid = capture(root, join(repo, 'cli/src/commands/codex.ts'), 'codexApp', [['--version']]);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /telegram.bot_token and telegram.chat_id/);
    assert(!invalid.stderr.includes('secret-test-token'));
  } finally {
    if (mounted) await rm(dirname(mounted), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
