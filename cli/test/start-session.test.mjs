import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {mkdtemp, mkdir, writeFile, rm, readdir, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {tsImport} from 'tsx/esm/api';
const {discoverSessionsScript, attachSessionScript} = await tsImport('../src/commands/start.ts', import.meta.url);
const repo = resolve(import.meta.dirname, '../..');

function discover(app, processes) {
  let output = '';
  const fs = {
    readdirSync: () => Object.keys(processes),
    readFileSync(file) {
      const entry = processes[file.split('/')[2]];
      if (entry.gone) throw Object.assign(new Error('Exited'), {code:'ENOENT'});
      if (file.endsWith('/cmdline')) return entry.args.join('\0') + '\0';
      const fields = Array(20).fill('0'); fields[19] = String(entry.started);
      return '100 (zellij) ' + fields.join(' ');
    },
    statSync(file) {
      if (file.includes('missing')) throw Object.assign(new Error('Gone'), {code:'ENOENT'});
      return {isSocket: () => !file.includes('regular'), isFile: () => true};
    },
  };
  runInNewContext(discoverSessionsScript, {
    require: name => name === 'node:fs' ? fs : path,
    process: {argv:['node', app], stdout:{write: value => {output += value;}}},
  });
  return JSON.parse(output);
}
const server = (app, suffix, started, root='/tmp') => ({started, args:[
  '/usr/local/bin/zellij', '--server', `${root}/structure-all-${suffix}/sockets/contract_version_1/container-${app}-${suffix}`,
]});

test('discovery picks original live session, excludes other apps, clients and dead sockets', () => {
  const sessions = discover('sample-app', {
    10: server('sample-app', 'new', 500),
    11: server('sample-app', 'old', 100, '/custom/tmp'),
    12: server('better', 'other', 1),
    13: server('sample-app', 'missing', 1),
    14: server('sample-app', 'regular', 1),
    15: {args:['zellij', 'attach', 'container-sample-app-old']},
    16: {gone:true},
    17: {args:['node', '-e', 'zellij --server']},
  });
  assert.deepEqual(sessions.map(s => s.name), ['container-sample-app-old', 'container-sample-app-new']);
  assert.equal(sessions[0].directory, '/custom/tmp/structure-all-old');
  assert.deepEqual(discover('sample', {10:server('sample-app', 'old', 100)}), []);
  assert.deepEqual(discover('sample-app', {}), []);
});

test('reattachment isolates nested Zellij state, never creates a session, and propagates failure', () => {
  let call, status;
  runInNewContext(attachSessionScript, {
    require: () => ({spawnSync: (...args) => {call=args; return {status:7};}}),
    process: {
      argv:['node','/tmp/structure-all-old','container-sample-app-old'],
      env:{PATH:'/bin', TERM:'xterm-256color', ZELLIJ:'0', ZELLIJ_SESSION_NAME:'outer', ZELLIJ_PANE_ID:'8', ZELLIJ_CONFIG_FILE:'/outer'},
      exit: code => {status=code;},
    }, console,
  });
  assert.deepEqual(Array.from(call[1]), ['--config','/tmp/structure-all-old/config.kdl','attach','container-sample-app-old']);
  const env = {...call[2].env};
  assert.deepEqual(env, {PATH:'/bin', TERM:'xterm-256color', ZELLIJ_CONFIG_DIR:'/tmp/structure-all-old', ZELLIJ_SOCKET_DIR:'/tmp/structure-all-old/sockets'});
  assert.equal(status, 7);
});

// Exercise the actual CLI dispatch and Docker argv with no real container changes.
const hooks = `
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
const mode=process.env.TEST_MODE;
const mountFailure=mode.startsWith('mount-');
let exists=mode!=='absent' && !mountFailure, running=mode!=='stopped', staging;
cp.execFileSync=(binary,args)=>{
  if(args[0]!=='inspect' || args[1]!=='structure-sample-app' || !exists) throw new Error('No container');
  const status=mode==='mount-exited'?'exited':running?'running':'created';
  return JSON.stringify([{Id:'fresh-id',State:{Running:running,Status:status},Config:{Labels:{'structure.runtime':'web-v1','structure.staging':staging},Env:['HOST_UID=1000','HOST_GID=1001']}}]);
};
cp.spawn=(binary,args)=>{
  console.log('ARGV:'+JSON.stringify(args));
  const child=new EventEmitter(); child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
  const probe=args[0]==='exec' && !args.includes('-it');
  if(args[0]==='run' || args[0]==='start') {exists=true;running=true;}
  queueMicrotask(()=>{
    if(mountFailure && (args[0]==='run' || (args[0]==='start' && mode==='mount-repeat'))) {
      running=false;
      if(args[0]==='run') staging=mode==='mount-foreign'?'another':args.find(arg=>arg.startsWith('structure.staging=')).split('=')[1];
      child.stderr.emit('data',mode==='mount-other'?'permission denied':'create mountpoint for /home/dev/.claude/.credentials.json mount: mountpoint "/run/host_virtiofs/Users/test" is outside of rootfs');
      child.emit('close',125);
      return;
    }
    if(probe) {
      child.stdout.emit('data',JSON.stringify(mode==='live'||mode==='attach-fails' ? [
        {name:'container-sample-app-old',directory:'/tmp/structure-all-old',started:100},
        {name:'container-sample-app-new',directory:'/tmp/structure-all-new',started:500}
      ]:[]));
      if(mode==='probe-fails') child.stderr.emit('data','Cannot inspect sessions');
    }
    child.emit('close', probe&&mode==='probe-fails' ? 1 : !probe&&mode==='attach-fails' ? 7 : 0);
  });
  return child;
};
syncBuiltinESMExports();
`;
async function fixture() {
  const root=await mkdtemp(join(tmpdir(),'structure-reattach-test-'));
  await mkdir(join(root,'apps/sample-app'),{recursive:true});
  await mkdir(join(root,'libs'));
  await mkdir(join(root,'claude'));
  await writeFile(join(root,'claude/.credentials.json'),'{}');
  await writeFile(join(root,'config.yaml'), `apps_dir: ${root}/apps\nlibs_dir: ${root}/libs\n`);
  await writeFile(join(root,'hooks.mjs'),hooks);
  return root;
}
function start(root, mode, name='sample-app') {
  const result=spawnSync(process.execPath, ['--import','tsx','--import',join(root,'hooks.mjs'),join(repo,'cli/src/index.ts'),'start',name], {
    cwd:join(repo,'cli'), encoding:'utf8',
    env:{...process.env, STRUCTURE_HOME:root, TEST_MODE:mode, ANTHROPIC_API_KEY:'', OPENAI_API_KEY:''},
  });
  return {...result, calls:result.stdout.split('\n').filter(line=>line.startsWith('ARGV:')).map(line=>JSON.parse(line.slice(5)))};
}

test('start reattaches before setup, preserves exact names, and never falls back after attachment errors', async () => {
  const root=await fixture();
  try {
    // Recovery must not require credential/config preparation or even config.yaml.
    await rm(join(root,'config.yaml'));
    for(const mode of ['live','attach-fails','probe-fails']) {
      const result=start(root,mode);
      assert.equal(result.status, mode==='live'?0:mode==='attach-fails'?7:1, result.stderr);
      assert.equal(result.calls.length, mode==='probe-fails'?1:2);
      assert(result.calls.every(args=>args[0]==='exec'));
      if(mode==='probe-fails') assert.match(result.stderr,/Cannot inspect sessions/);
      else {
        assert.match(result.stdout,/Reattaching to sample-app\./);
        assert(!result.stdout.split('ARGV:')[0].includes('Choose a session'));
        assert.deepEqual(result.calls[1].slice(-2), ['/tmp/structure-all-old','container-sample-app-old']);
        assert.equal(result.calls[1][result.calls[1].indexOf('--user')+1], '1000:1001');
      }
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test('start retains normal launcher for no session, stopped and new workspaces; prefixes do not match', async () => {
  const root=await fixture();
  try {
    for(const mode of ['empty','stopped','absent']) {
      const result=start(root,mode);
      assert.equal(result.status,0,result.stderr);
      assert(result.calls.at(-1).includes('/usr/local/lib/structure/mail/dist/attach.mjs'));
      assert.equal(result.calls.filter(args=>args[0]==='run').length, mode==='absent'?1:0);
      assert.equal(result.calls.filter(args=>args[0]==='start').length, mode==='stopped'?1:0);
    }
    const prefix=start(root,'live','better');
    assert.equal(prefix.status,1);
    assert.match(prefix.stderr,/app 'better' not found/);
    assert.deepEqual(prefix.calls,[]);
    const invalid=start(root,'live','../sample-app');
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/Invalid app name/);
    assert.deepEqual(invalid.calls,[]);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('workspace bind sources are private, survive temp cleanup and are only created on first launch', async () => {
  const root = await fixture();
  try {
    const runtime = join(root, 'runtime');
    const invalid = join(root, 'secrets.yaml');
    await writeFile(invalid, 'telegram:\n  chat_id: incomplete\n');
    const failed = start(root, 'absent');
    assert.notEqual(failed.status, 0);
    assert.deepEqual(await readdir(runtime), []);
    await rm(invalid);
    const first = start(root, 'absent');
    assert.equal(first.status, 0, first.stderr);
    const args = first.calls.find(call => call[0] === 'run');
    const label = args.find(arg => arg.startsWith('structure.staging=')).split('=')[1];
    const directory = join(runtime, label);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const mounts = args.filter(arg => arg.includes(':/structure-staging/'));
    for (const file of ['workspace.yaml', 'package.json', 'mailbox.json']) {
      const mount = mounts.find(arg => arg.endsWith(':/structure-staging/' + file + ':ro'));
      const source = mount.split(':')[0];
      assert.equal(path.dirname(source), directory);
      assert((await stat(source)).isFile());
      if (file === 'mailbox.json') assert.equal((await stat(source)).mode & 0o777, 0o600);
    }
    for (const mode of ['empty', 'stopped']) {
      const result = start(root, mode);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(await readdir(runtime), [label]);
    }
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('a VirtioFS mount failure retries only the newly created workspace once by ID', async () => {
  const root = await fixture();
  try {
    for (const mode of ['mount-recover','mount-repeat','mount-foreign','mount-exited','mount-other']) {
      const result = start(root, mode);
      assert.equal(result.status, mode === 'mount-recover' ? 0 : 1, result.stderr);
      assert.equal(result.calls.filter(args => args[0] === 'run').length, 1);
      const retries = result.calls.filter(args => args[0] === 'start');
      assert.deepEqual(retries, ['mount-recover','mount-repeat'].includes(mode) ? [['start','fresh-id']] : []);
    }
  } finally { await rm(root,{recursive:true,force:true}); }
});
