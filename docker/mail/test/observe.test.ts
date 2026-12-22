import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import pg from "pg";
import { serve } from "../src/daemon.js";
import { rpc } from "../src/common.js";

import { Observation, parseRule } from "../src/observe.js";
import { codexActivity, hookActivity } from "../src/activity.js";

test("rules match exact structured events and tool names", () => {
  const rule = parseRule("message | tool.failed(shell) every 2m");
  assert.equal(rule.seconds, 120);
  assert(rule.matches({ kind: "tool.failed", tool: "shell" }));
  assert(rule.matches({ kind: "message" }));
  assert(!rule.matches({ kind: "tool.failed", tool: "other" }));
  assert(!rule.matches({ kind: "tool.finished", tool: "shell" }));
  assert(parseRule("every 5m").matches({ kind: "waiting" }));
  for (const bad of [
    "every 0m",
    "tool.*",
    "turn.finished(shell)",
    "message |",
    "eval()",
    "every 10s",
  ])
    assert.throws(() => parseRule(bad));
});

test("capture includes public summaries and tool boundaries only", () => {
  const item = {
    type: "reasoning",
    summary: ["public"],
    content: ["private"],
    encryptedContent: "secret",
  };
  assert.deepEqual(codexActivity("item/completed", { item }), {
    kind: "summary",
    text: "public",
  });
  assert.equal(
    codexActivity("item/completed", {
      item: { type: "userMessage", text: "private" },
    }),
    undefined,
  );
  assert.deepEqual(
    hookActivity({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls", env: "secret" },
    }),
    [{ kind: "tool.started", tool: "shell", text: "ls" }],
  );
  assert.deepEqual(
    hookActivity({ hook_event_name: "Stop", last_assistant_message: "done" }),
    [{ kind: "message", text: "done" }, { kind: "turn.finished" }],
  );
});

test("directed grants, incremental peeks, durable watch delivery, revocation", async () => {
  const opts = {
    host: process.env.PGHOST || "/run/postgresql",
    user: process.env.PGUSER || "dev",
  };
  const database = "external_test_" + randomBytes(6).toString("hex");
  const root = new pg.Client({ ...opts, database: "postgres" });
  await root.connect();
  await root.query("CREATE DATABASE " + database);
  const pool = new pg.Pool({ ...opts, database });
  const dir = await mkdtemp(join(tmpdir(), "external-mail-"));
  const socket = join(dir, "mail.sock");
  const admin = { socket, token: "admin" },
    agent = { socket, token: randomUUID() },
    external = { socket, token: randomUUID() };
  const launch = () =>
    serve(socket, admin.token, "monitor", pool, {}, external.token);
  let service = await launch();
  const close = async () => {
    const done = once(service.server, "close");
    service.server.close();
    await done;
  };
  try {
    const monitor = { socket, token: "monitor" },
      claude = { socket, token: randomUUID() };
    const target = "codex",
      pair = { observer: "claude", target };
    const toggle = (permission: string) =>
      rpc(monitor, "observation_toggle", { ...pair, permission });
    const peek = (args = {}) => rpc(claude, "peek", { target, ...args });
    const watch = () =>
      rpc(claude, "watch", {
        action: "set",
        target,
        rule: "tool.failed(shell) every 2m",
      });
    const record = (text: string, kind = "message") =>
      rpc(agent, "activity", { kind, text, tool: "shell" });
    await rpc(admin, "register", {
      agent: target,
      harness: target,
      token: agent.token,
    });
    await rpc(admin, "register", {
      agent: "claude",
      harness: "claude",
      token: claude.token,
    });
    await rpc(claude, "state", { state: "idle" });
    assert.equal((await rpc(monitor, "observation_panel")).length, 6);
    await assert.rejects(
      rpc(claude, "observation_toggle", { ...pair, permission: "peek" }),
    );
    await assert.rejects(rpc(external, "peek", { target }));
    await assert.rejects(peek(), /disabled/);
    await assert.rejects(watch(), /disabled/);
    await record("before");
    await toggle("peek");
    assert.deepEqual((await peek()).events, []);
    await assert.rejects(rpc(agent, "peek", { target: "claude" }));
    await record("a");
    await record("b");
    await record("c");
    const tail = await peek({ limit: 2 });
    assert.deepEqual(
      tail.events.map((e: any) => e.text),
      ["b", "c"],
    );
    const first = await peek({ since: "2000-01-01T00:00:00Z", limit: 1 });
    assert(first.has_more);
    assert.equal(first.events[0].text, "a");
    assert.deepEqual((await peek({ after: first.cursor })).events, tail.events);
    await toggle("watch");
    await watch();
    await rpc(monitor, "observation_toggle", {
      observer: target,
      target: "claude",
      permission: "watch",
    });
    await assert.rejects(
      rpc(agent, "watch", { action: "set", target: "claude", rule: "message" }),
      /loop/,
    );
    await record("ok", "tool.finished");
    assert.equal(
      (await rpc(claude, "watch", { action: "list" }))[0].pending,
      null,
    );
    await record("sensitive output", "tool.failed");
    await close();
    service = await launch();
    const delivery = new Observation(service.store);
    await delivery.flush();
    const inbox = async () => (await rpc(claude, "get_messages")).messages;
    assert.equal((await inbox()).length, 0);
    const flush = async () => {
      await pool.query("UPDATE observation SET due=now()");
      await delivery.flush();
    };
    await flush();
    const [notice] = await inbox();
    assert.match(notice.body, /tool.failed/);
    assert(!notice.body.includes("sensitive"));
    await pool.query("UPDATE wake_state SET due=now()");
    assert.match((await rpc(claude, "wake")).text, /Watch/);
    await toggle("peek");
    await assert.rejects(peek());
    await record("another", "tool.failed");
    await flush();
    assert.equal((await inbox()).length, 1);
    await rpc(claude, "ack_messages", { ids: [notice.id] });
    await flush();
    assert.notEqual((await inbox())[0].id, notice.id);
    await toggle("watch");
    await toggle("peek");
    assert.deepEqual((await peek()).events, []);
    assert.equal(
      (await rpc(claude, "watch", { action: "list" }))[0].rule,
      null,
    );
  } finally {
    await close();
    await pool.end();
    await root.query("DROP DATABASE " + database);
    await root.end();
    await rm(dir, { recursive: true, force: true });
  }
});
