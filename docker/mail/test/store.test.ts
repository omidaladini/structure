import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, rm, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serve } from "../src/daemon.js";
import { rpc } from "../src/common.js";
import { reportState, flushLifecycle } from "../src/lifecycle.js";

test("persistent MCP mail, identities, offline retention, retry fencing, and passive monitoring", async () => {
  const db = "mail_test_" + randomBytes(6).toString("hex");
  const opts = {
    host: process.env.PGHOST || "/run/postgresql",
    user: process.env.PGUSER || "dev",
  };
  const root = new pg.Client({ ...opts, database: "postgres" });
  await root.connect();
  await root.query("CREATE DATABASE " + db);
  const pool = new pg.Pool({ ...opts, database: db });
  const dir = await mkdtemp(join(tmpdir(), "mail-test-"));
  const socket = join(dir, "mail.sock");
  const admin = { socket, token: "admin-test" },
    monitor = { socket, token: "monitor-test" };
  let daemon = await serve(socket, admin.token, monitor.token, pool);
  const clients: Client[] = [];
  try {
    const contexts: any = {};
    for (const agent of ["claude", "codex", "opencode"]) {
      const token = randomBytes(32).toString("hex");
      const reg = await rpc(admin, "register", {
        agent,
        harness: agent,
        token,
      });
      contexts[agent] = { ...reg, socket, token };
      await rpc(contexts[agent], "state", {
        state: "idle",
        target: { session: randomUUID(), adapter: "test" },
      });
    }
    const { claude, codex, opencode } = contexts;
    // A lost Stop report must survive, and an old retry must not overwrite a
    // later user turn. Keep this spool outside the daemon's automatic scanner.
    const spool = await mkdtemp(join(tmpdir(), "mail-lifecycle-test-"));
    try {
      const directory = join(spool, "agent-claude");
      await mkdir(directory);
      const durable = { ...claude, directory };
      await writeFile(join(directory, "context.json"), JSON.stringify(durable));
      await rpc(claude, "state", { state: "busy" });
      await reportState({ ...durable, socket: join(spool, "missing.sock") }, "idle", {}, "Stop");
      assert.equal((await daemon.store.caller(claude.token)).state, "busy");
      assert((await readdir(directory)).some(f => f.startsWith("state-event-")));
      await flushLifecycle(spool, daemon.store);
      assert.equal((await daemon.store.caller(claude.token)).state, "idle");
      await reportState({ ...durable, socket: join(spool, "missing.sock") }, "idle", {}, "Stop");
      await new Promise(r => setTimeout(r, 5));
      await reportState(durable, "busy", {}, "UserPromptSubmit");
      await flushLifecycle(spool, daemon.store);
      assert.equal((await daemon.store.caller(claude.token)).state, "busy", "stale Stop retry must not override a newer turn");
      assert(!(await readdir(directory)).some(f => f.startsWith("state-event-")));
      await reportState(durable, "idle", {}, "Stop");
    } finally { await rm(spool, { recursive: true, force: true }); }

    await assert.rejects(
      rpc(admin, "register", {
        agent: "codex",
        harness: "codex",
        token: randomBytes(32).toString("hex"),
      }),
      /live owner/,
    );
    const file = join(dir, "codex.json");
    await writeFile(file, JSON.stringify(codex));
    const client = new Client({ name: "integration-test", version: "1" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve("dist/bridge.mjs"), file],
        stderr: "inherit",
      }),
    );
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 6);
    assert(tools.every(tool => tool._meta?.["anthropic/alwaysLoad"] === true));
    const body = "PRIVATE_BODY_\x1b[2J_not_in_notification";
    const sent = await Promise.all(
      Array.from({ length: 6 }, () =>
        rpc(claude, "send_message", {
          recipient: "codex",
          body,
          idempotency_key: "retry",
        }),
      ),
    );
    assert.equal(new Set(sent.map((m) => m.id)).size, 1);
    await assert.rejects(
      rpc(claude, "send_message", {
        recipient: "codex",
        body: "different",
        idempotency_key: "retry",
      }),
      /different message/,
    );
    await assert.rejects(
      rpc(claude, "send_message", {
        recipient: "absent",
        body: "x",
        idempotency_key: "missing",
      }),
      /Unknown recipient/,
    );
    await assert.rejects(
      rpc(codex, "ack_messages", { ids: [sent[0].id] }),
      /fetched/,
    );
    const before = (await pool.query("SELECT * FROM messages ORDER BY ordinal"))
      .rows;
    const wakeBefore = (
      await pool.query("SELECT * FROM wake_state ORDER BY agent")
    ).rows;
    assert.equal((await rpc<any[]>(monitor, "history", {}))[0].body, body);
    await rpc(monitor, "list_agents");
    assert.deepEqual(
      (await pool.query("SELECT * FROM messages ORDER BY ordinal")).rows,
      before,
    );
    assert.deepEqual(
      (await pool.query("SELECT * FROM wake_state ORDER BY agent")).rows,
      wakeBefore,
    );
    await assert.rejects(
      rpc(monitor, "ack_messages", { ids: [sent[0].id] }),
      /read-only/,
    );
    await pool.query("UPDATE wake_state SET due=now()");
    for (const state of ["busy", "waiting", "starting"]) {
      await rpc(codex, "state", { state });
      assert.equal(await rpc(codex, "wake"), null, `no wake while ${state}`);
    }
    await rpc(codex, "state", { state: "idle" });
    const wake = await rpc(codex, "wake");
    assert.equal(wake.text, "You have a message from Claude.");
    assert(!JSON.stringify(wake).includes(body));
    assert.equal(await rpc(codex, "wake"), null, "one wake in flight");
    await rpc(codex, "state", { state: "busy" });
    assert.equal(await rpc(codex, "tool_notice"), null, "inline notice cannot race an in-flight idle wake");
    await rpc(codex, "state", { state: "idle" });
    await rpc(opencode, "send_message", {
      recipient: "codex",
      body: "another",
      idempotency_key: "another",
    });
    await rpc(codex, "wake_result", { generation: wake.generation });
    const result: any = await client.callTool({
      name: "get_messages",
      arguments: {},
    });
    const inbox = JSON.parse(result.content[0].text);
    assert.equal(inbox.messages.length, 2);
    assert.equal(inbox.messages[0].body, body);
    await assert.rejects(
      rpc(opencode, "ack_messages", { ids: [sent[0].id] }),
      /your inbox/,
    );
    const ids = inbox.messages.map((m: any) => m.id);
    await rpc(codex, "ack_messages", { ids });
    await rpc(codex, "ack_messages", { ids });
    assert.equal((await rpc(codex, "get_messages")).messages.length, 0);
    // Inline notices reach busy recipients, coalesce parallel completions, and
    // share the idle adapter's retry budget without fetching or acknowledging.
    for (const recipient of ["claude", "codex", "opencode"]) {
      const ctx = contexts[recipient];
      const sender = recipient === "claude" ? codex : claude;
      await rpc(ctx, "state", { state: "busy" });
      const message = await rpc(sender, "send_message", {
        recipient, body: "BOUNDARY_PRIVATE_BODY", idempotency_key: "boundary-" + recipient,
      });
      // A fresh arrival must not wait for the idle adapter's coalescing delay.
      const notices = await Promise.all(Array.from({ length: 8 }, () => rpc(ctx, "tool_notice")));
      assert.equal(notices.filter(Boolean).length, 1);
      assert.match(notices.find(Boolean).text, /^You have a message from /);
      assert(!JSON.stringify(notices).includes("BOUNDARY_PRIVATE_BODY"));
      const row = (await pool.query("SELECT fetched_at,ack_at FROM messages WHERE id=$1", [message.id])).rows[0];
      assert.deepEqual(row, { fetched_at: null, ack_at: null });
      assert.equal((await daemon.store.caller(ctx.token)).state, "busy");
      await rpc(ctx, "state", { state: "idle" });
      assert.equal(await rpc(ctx, "wake"), null, "inline delivery suppresses immediate idle wake");
      const nextMessage = await rpc(sender, "send_message", {
        recipient, body: "second", idempotency_key: "boundary-next-" + recipient,
      });
      await rpc(ctx, "state", { state: "waiting" });
      assert.equal(await rpc(ctx, "tool_notice"), null, "no notice during a dialog");
      await rpc(ctx, "state", { state: "busy" });
      assert(await rpc(ctx, "tool_notice"), "new mail bypasses previous generation cooldown");
      await rpc(ctx, "get_messages");
      await rpc(ctx, "ack_messages", { ids: [message.id, nextMessage.id] });
      assert.equal(await rpc(ctx, "tool_notice"), null);
      await rpc(ctx, "state", { state: "idle" });
    }
    await rpc(codex, "unregister_agent");
    const offline = await rpc(claude, "send_message", {
      recipient: "codex",
      body: "offline message",
      idempotency_key: "offline",
    });
    await assert.rejects(rpc(codex, "get_messages"), /expired/);
    const token = randomBytes(32).toString("hex");
    const newer = await rpc(admin, "register", {
      agent: "codex",
      harness: "codex",
      token,
    });
    const next = { ...newer, socket, token };
    await assert.rejects(
      rpc(codex, "register_agent"),
      /expired/,
      "old run cannot reclaim replacement",
    );
    assert.equal((await rpc(next, "get_messages")).messages[0].id, offline.id);
    await new Promise<void>((r) => daemon.server.close(() => r()));
    daemon = await serve(socket, admin.token, monitor.token, pool);
    assert.equal(
      (await rpc(next, "get_messages")).messages[0].id,
      offline.id,
      "survives daemon restart",
    );
    await pool.query(
      "UPDATE agent_runs SET lease_until=now()-interval '1 minute' WHERE id=$1",
      [next.run],
    );
    await rpc(next, "register_agent");
    assert.equal((await rpc(next, "get_messages")).messages[0].id, offline.id);
    await rpc(next, "state", { state: "idle" });
    for (let i = 0; i < 3; i++) {
      await pool.query("UPDATE wake_state SET due=now(),claimed_until=NULL WHERE agent='codex'");
      const retry = await rpc(next, "wake");
      assert(retry);
      await rpc(next, "wake_result", { generation: retry.generation });
    }
    await pool.query("UPDATE wake_state SET due=now() WHERE agent='codex'");
    assert.equal(await rpc(next, "wake"), null, "ignored notifications have bounded retries");
    assert.equal((await rpc(next, "get_messages")).messages[0].id, offline.id, "retry limit never drops mail");
    assert.match((await rpc<any[]>(monitor, "list_agents")).find(a => a.id === "codex").delivery_error, /retry limit/);
    await rpc(next, "wake_ready");
    assert(await rpc(next, "wake"), "restoring the adapter re-arms retained mail");
    await rpc(next, "heartbeat", { delivery_error: "Viewing scrollback; return to the live prompt" });
    assert.match((await rpc<any[]>(monitor, "list_agents")).find(a => a.id === "codex").delivery_error, /scrollback/);
    await rpc(next, "heartbeat", { delivery_error: null });
    assert.equal((await rpc<any[]>(monitor, "list_agents")).find(a => a.id === "codex").delivery_error, null);
    const history = await rpc<any[]>(monitor, "history", { limit: 1 });
    const older = await rpc<any[]>(monitor, "history", {
      before: history[0].ordinal,
    });
    assert(!older.some((m) => m.id === history[0].id));
  } finally {
    for (const client of clients) await client.close();
    await new Promise<void>((r) => daemon.server.close(() => r()));
    await pool.end();
    await root.query("DROP DATABASE " + db);
    await root.end();
    await rm(dir, { recursive: true, force: true });
  }
});
