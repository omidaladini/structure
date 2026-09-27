import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { tsImport } from 'tsx/esm/api';

const {probeApp, listApps, formatAppList} = await tsImport('../src/tunnel/list.ts', import.meta.url);
const {getPortForApp} = await tsImport('../src/docker.ts', import.meta.url);
const domain = 'app.example.com';

async function server(t, handler, port = 0) {
  const origin = createServer(handler);
  await new Promise((resolve, reject) => { origin.once('error', reject); origin.listen(port, '127.0.0.1', resolve); });
  const close = () => new Promise(resolve => { origin.close(resolve); origin.closeAllConnections(); });
  t.after(close);
  return {port:origin.address().port, close};
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'structure-list-test-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  await mkdir(join(home, 'apps'));
  return home;
}

test('listing probes HEAD with the public host and reports redirects/errors as responding', async t => {
  let hits = 0;
  const origin = await server(t, (req, res) => {
    hits++;
    assert.equal(req.method, 'HEAD');
    assert.equal(req.headers.host, `live.${domain}`);
    assert.equal(req.headers['x-forwarded-proto'], 'https');
    res.writeHead(hits === 1 ? 302 : 500, {location:'https://must-not-follow.invalid/'}).end();
  });
  const redirect = await probeApp('live', origin.port, domain);
  const error = await probeApp('live', origin.port, domain);
  assert.equal(redirect.status, 302);
  assert.equal(error.status, 500);
  assert.equal(hits, 2);
  assert.match(formatAppList([redirect]), /https:\/\/live\.app\.example\.com\//);
});

test('listing distinguishes a deadline from a closed port and hides both by default', async t => {
  const silent = await server(t, () => {});
  const timeout = await probeApp('silent', silent.port, domain, 40);
  assert.equal(timeout.status, 'timeout');
  await silent.close();
  const offline = await probeApp('stopped', silent.port, domain);
  assert.equal(offline.status, 'offline');
  assert.doesNotMatch(formatAppList([timeout, offline]), /https:\/\//);
  assert.match(formatAppList([timeout, offline]), /No apps responded/);
  assert.match(formatAppList([timeout, offline], true), /timeout/);
  assert.match(formatAppList([timeout, offline], true), /offline/);
  assert.match(formatAppList([]), /No apps found/);
});

test('listing discovers added app directories and filters nonresponding subdomains', async t => {
  const home = await fixture(t), apps = join(home, 'apps');
  assert.deepEqual(await listApps(apps, domain), []);
  const name = 'tunnel-list-live-test';
  await mkdir(join(apps, name));
  await server(t, (_req, res) => res.writeHead(204).end(), getPortForApp(name));
  const statuses = await listApps(apps, domain);
  assert.deepEqual(statuses, [{url:`https://${name}.${domain}/`, port:getPortForApp(name), status:204}]);
  await rm(join(apps, name), {recursive:true});
  assert.deepEqual(await listApps(apps, domain), []);
});

test('CLI list works alongside the tunnel lock without reading credentials or modifying state', async t => {
  const home = await fixture(t);
  await mkdir(join(home, 'tunnel'));
  await writeFile(join(home, 'tunnel/command.lock'), 'running-tunnel');
  await writeFile(join(home, 'tunnel/state.json'), 'intentionally unreadable JSON');
  await writeFile(join(home, 'secrets.yaml'), 'intentionally unreadable credentials');
  await writeFile(join(home, 'config.yaml'), `apps_dir: ${home}/apps\nlibs_dir: ${home}/libs\ncloudflare:\n  zone: example.com\n  domain: ${domain}\n  allowed_emails: test@example.com\n`);
  const name = 'tunnel-list-cli-test';
  await mkdir(join(home, 'apps', name));
  await server(t, (_req, res) => res.writeHead(405).end(), getPortForApp(name));
  const run = args => new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--import', resolve(import.meta.dirname, '../node_modules/tsx/dist/loader.mjs'), resolve(import.meta.dirname, '../src/index.ts'), 'tunnel', ...args], {
      env:{...process.env, STRUCTURE_HOME:home, CLOUDFLARE_API_TOKEN:''}, stdio:['ignore','pipe','pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
    child.once('error', reject); child.once('close', code => resolveRun({code, output}));
  });
  for (const args of [['list'], ['list', '--all']]) {
    const result = await run(args);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /tunnel-list-cli-test\.app\.example\.com/);
    assert.match(result.output, /405/);
  }
  assert.equal((await run(['list', '--migrate-ngrok'])).code, 1);
  assert.equal(await readFile(join(home, 'tunnel/command.lock'), 'utf8'), 'running-tunnel');
  assert.equal(await readFile(join(home, 'tunnel/state.json'), 'utf8'), 'intentionally unreadable JSON');
});
