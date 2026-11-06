import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.js';
import { configureDeveloper, developerSettings, retryTelegram } from '../src/developer.js';
import { deliverTelegram, telegramParts } from '../src/telegram.js';
import { DeveloperMenu } from '../src/developer-menu.js';
import { serve } from '../src/daemon.js';
import { rpc } from '../src/common.js';
import { spawn } from 'node:child_process';

test('developer inbox retains, auto-acks, forwards as developer, and persists routing', async () => {
  const opts = { host: process.env.PGHOST || '/run/postgresql', user: process.env.PGUSER || 'dev' };
  const db = 'developer_test_' + randomBytes(6).toString('hex');
  const root = new pg.Client({ ...opts, database: 'postgres' });
  await root.connect();
  await root.query('CREATE DATABASE ' + db);
  const pool = new pg.Pool({ ...opts, database: db });
  const store = new Store(pool, { developer_name: 'Alex' });
  const dir = await mkdtemp(join(tmpdir(), 'developer-mail-test-'));
  try {
    await store.init();
    const caller = { agent: 'codex', id: randomUUID() };
    const input = { recipient: 'alex', body: 'Please review this', idempotency_key: randomUUID() };
    const settings = await developerSettings(store);
    assert.equal(settings.id, 'alex'); assert.equal(settings.label, 'Alex');
    assert.equal(settings.mode, 'keep'); assert.equal(settings.telegram_ready, false);
    const sent = await Promise.all(Array.from({ length: 8 }, () => store.send(caller, input)));
    assert.equal(new Set(sent.map(s => s.id)).size, 1);
    assert.equal(sent.filter(s => !s.duplicate).length, 1);
    assert.equal(sent[0].status, 'acknowledged');
    assert.equal((await store.history({})).length, 1);
    assert((await store.history({}))[0].ack_at);
    assert.equal((await store.list()).find(a => a.id === 'alex').pending, 0);
    assert.equal((await pool.query("SELECT * FROM wake_state WHERE agent='alex'")).rowCount, 0);
    await assert.rejects(store.register({ agent: 'alex', harness: 'codex', token: 'a'.repeat(32) }), /Developer mailbox/);
    await assert.rejects(configureDeveloper(store, { mode: 'agent', target: 'alex' }), /existing agent/);
    await assert.rejects(configureDeveloper(store, { mode: 'agent', target: 'missing' }), /existing agent/);
    await assert.rejects(configureDeveloper(store, { mode: 'telegram' }), /secrets.yaml/);

    await configureDeveloper(store, { mode: 'agent', target: 'claude' });
    const forwardedInput = { ...input, idempotency_key: randomUUID() };
    const forwarded = await Promise.all(Array.from({ length: 5 }, () => store.send(caller, forwardedInput)));
    assert.equal(forwarded.filter(s => !s.duplicate).length, 1);
    const inbox = await store.get({ agent: 'claude' }, {});
    assert.equal(inbox.messages.length, 1);
    const copy = inbox.messages[0];
    assert.equal(copy.sender, 'alex', 'forward must appear from the developer, never Codex');
    assert.equal(copy.body, input.body); assert.equal(copy.forwarded_from, forwarded[0].id);
    assert.equal(copy.reply_to, forwarded[0].id);
    assert.equal((await pool.query("SELECT generation FROM wake_state WHERE agent='claude'")).rows[0].generation, copy.seq);
    const original = (await store.history({})).find(m => m.id === forwarded[0].id);
    assert.equal(original.sender, 'codex'); assert.equal(original.recipient, 'alex'); assert(original.ack_at);
    assert.equal((await store.list()).find(a => a.id === 'claude').pending, 1);
    await store.ack({ agent: 'claude' }, { ids: [copy.id] });
    const restarted = new Store(pool, { developer_name: 'Alex' });
    await restarted.init();
    assert.equal((await developerSettings(restarted)).target, 'claude');
    await configureDeveloper(store, { mode: 'keep' });
    await store.send(caller, { ...input, idempotency_key: randomUUID() });
    assert.equal((await store.get({ agent: 'claude' }, {})).messages.length, 0, 'changing mode only applies to new messages');

    // Verify RPC capability boundaries and never return Telegram credentials.
    const socket = join(dir, 'mail.sock');
    const daemon = await serve(socket, 'admin', 'monitor', pool, { developer_name: 'Alex' });
    try {
      const token = 'b'.repeat(32);
      await rpc({ socket, token: 'admin' }, 'register', { agent: 'codex', harness: 'codex', token });
      await assert.rejects(rpc({ socket, token }, 'configure_developer', { mode: 'keep' }), /Unknown mailbox operation/);
      await assert.rejects(rpc({ socket, token: 'monitor' }, 'ack_messages', { ids: [sent[0].id] }), /read-only/);
      await rpc({ socket, token: 'monitor' }, 'configure_developer', { mode: 'agent', target: 'opencode' });
      assert.equal((await rpc({ socket, token: 'monitor' }, 'developer_settings')).target, 'opencode');
      const monitorConfig = join(dir, 'monitor.json');
      await writeFile(monitorConfig, JSON.stringify({ socket, token: 'monitor' }));
      const terminal = spawn(process.execPath, [resolve('dist/monitor.mjs')], {
        env: { ...process.env, STRUCTURE_MAIL_MONITOR: monitorConfig }, stdio: 'pipe',
      });
      let output = '', errors = '';
      terminal.stdout.on('data', chunk => { output += chunk; });
      terminal.stderr.on('data', chunk => { errors += chunk; });
      const until = async (condition: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 100; i++) {
          if (await condition()) return;
          await new Promise(r => setTimeout(r, 30));
        }
        assert.fail('Monitor did not respond: ' + errors + output);
      };
      try {
        await until(() => output.includes('[M] settings'));
        terminal.stdin.write('m');
        await until(() => output.includes('[K] Keep + auto-ack'));
        terminal.stdin.write('a');
        await until(() => output.includes('Forward as Alex: choose an agent'));
        terminal.stdin.write('\x1b[B\r');
        await until(async () => (await developerSettings(store)).target === 'codex');
        terminal.stdin.write('k');
        await until(async () => (await developerSettings(store)).mode === 'keep');
        output = '';
        terminal.stdin.write('\x1b');
        await until(() => output.includes('0 all 1 Claude'));
        assert.equal(errors, '');
      } finally {
        terminal.kill('SIGTERM');
        await new Promise(resolve => terminal.once('exit', resolve));
      }
    } finally { await new Promise<void>(resolve => daemon.server.close(() => resolve())); }

    const telegram = new Store(pool, { developer_name: 'Alex', telegram: { bot_token: '123:test-token', chat_id: '456' } });
    await telegram.init();
    assert(!JSON.stringify(await developerSettings(telegram)).includes('test-token'));
    await configureDeveloper(telegram, { mode: 'telegram' });
    const telegramInput = { ...input, body: '🙂'.repeat(2500), idempotency_key: randomUUID() };
    const queued = await telegram.send(caller, telegramInput);
    await telegram.send(caller, telegramInput);
    assert.equal((await pool.query('SELECT count(*) FROM telegram_outbox')).rows[0].count, '1');
    assert.equal((await store.history({})).find(m => m.id === queued.id).ack_at, null);
    const requests: any[] = [];
    const request = async (_url: any, options: any) => {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), { status: 200 });
    };
    await Promise.all([deliverTelegram(telegram, request), deliverTelegram(telegram, request)]);
    assert.equal(requests.length, 1, 'only one worker can deliver a claimed chunk');
    assert.equal((await store.history({})).find(m => m.id === queued.id).ack_at, null);
    await pool.query('UPDATE telegram_outbox SET due=now()');
    await deliverTelegram(telegram, async () => new Response(JSON.stringify({ ok: false, parameters: { retry_after: 60 } }), { status: 429 }));
    let outbox = (await pool.query('SELECT * FROM telegram_outbox')).rows[0];
    assert.equal(outbox.next_part, 1); assert.equal(outbox.attempts, 1);
    assert(outbox.due.getTime() > Date.now() + 55000);
    assert.match((await developerSettings(telegram)).delivery_error!, /HTTP 429/);
    // A restart retries only the undelivered part, even after changing the route.
    const telegramRestart = new Store(pool, telegram.config); await telegramRestart.init();
    await configureDeveloper(telegramRestart, { mode: 'keep' });
    await retryTelegram(telegramRestart);
    await deliverTelegram(telegramRestart, request);
    assert.equal(requests.length, 2);
    assert(requests.every(r => r.chat_id === '456' && r.text.length <= 4096 && !r.parse_mode));
    assert.equal(requests.map(r => r.text).join(''), `Structure: codex -> alex\n\n${telegramInput.body}`);
    assert((await store.history({})).find(m => m.id === queued.id).ack_at);
    assert.equal((await developerSettings(telegram)).pending, 0);

    await configureDeveloper(telegram, { mode: 'telegram' });
    await telegram.send(caller, { ...input, idempotency_key: randomUUID() });
    for (let i = 0; i < 4; i++) {
      await pool.query('UPDATE telegram_outbox SET due=now()');
      await deliverTelegram(telegram, async () => { throw new Error('https://api.telegram.org/bot123:test-token'); });
    }
    outbox = (await pool.query('SELECT * FROM telegram_outbox WHERE NOT done')).rows[0];
    assert.equal(outbox.attempts, 3); assert(!outbox.error.includes('test-token'));
    assert.equal((await developerSettings(telegram)).pending, 1);
    assert.equal((await store.history({}))[0].ack_at, null);
    // Missing credentials after restart must not drop incoming developer mail.
    const missingCredentials = new Store(pool, { developer_name: 'Alex' });
    await missingCredentials.init();
    const retained = await missingCredentials.send(caller, { ...input, idempotency_key: randomUUID() });
    assert.equal(retained.status, 'queued');
    assert.equal((await pool.query('SELECT chat_id FROM telegram_outbox WHERE message=$1', [retained.id])).rows[0].chat_id, '456');
  } finally {
    await pool.end();
    await root.query('DROP DATABASE ' + db);
    await root.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Telegram chunks preserve Unicode and the full message', () => {
  const text = 'x'.repeat(3999) + '🙂' + 'abc'.repeat(4000);
  const parts = telegramParts(text);
  assert.equal(parts.join(''), text);
  assert(parts.every(p => p.length <= 4000 && !/[\uD800-\uDBFF]$/.test(p)));
});

test('ASCII mailbox options select keep, agent, Telegram, and retries', () => {
  const menu = new DeveloperMenu();
  const settings = { id: 'alex', label: 'Alex', mode: 'keep' as const, target: null, telegram_ready: false, telegram_chat: null, pending: 0, delivery_error: null };
  const agents = [{ id: 'alex', label: 'Alex', harness: 'developer', status: 'auto-ack' }, ...['claude', 'codex', 'opencode'].map(id => ({ id, label: id, harness: id, status: 'offline' }))];
  menu.open = true;
  assert.deepEqual(menu.key({ name: 'k' }, settings, agents), { mode: 'keep' });
  assert.equal(menu.key({ name: 't' }, settings, agents), undefined);
  settings.telegram_ready = true;
  assert.deepEqual(menu.key({ name: 't' }, settings, agents), { mode: 'telegram' });
  assert.deepEqual(menu.key({ name: 'r' }, settings, agents), { retry: true });
  menu.key({ name: 'a' }, settings, agents);
  menu.key({ name: 'down' }, settings, agents);
  assert.deepEqual(menu.key({ name: 'return' }, settings, agents), { mode: 'agent', target: 'codex' });
  assert(menu.lines(settings, agents, 3).some(l => l.includes('codex')));
  menu.key({ name: 'escape' }, settings, agents);
  assert.equal(menu.open, false); assert.equal(menu.choosingAgent, false);
});
