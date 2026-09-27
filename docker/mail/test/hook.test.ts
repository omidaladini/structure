import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

test("Claude child activity and unrelated notifications do not overwrite the parent lifecycle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mail-hook-test-"));
  const calls: any[] = [];
  const socket = join(directory, "mail.sock");
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body)); res.end('{"ok":true}');
  });
  await new Promise<void>(r => server.listen(socket, r));
  const file = join(directory, "context.json");
  await writeFile(file, JSON.stringify({ directory, socket, token: "fake", harness: "claude", run: "test" }));
  const hook = (event: object) => new Promise<void>((resolveHook, reject) => {
    const child = spawn(process.execPath, [resolve("dist/hook.mjs"), file], { stdio: ["pipe", "ignore", "pipe"] });
    let error = ""; child.stderr.on("data", chunk => error += chunk);
    child.on("error", reject); child.on("exit", code => code === 0 ? resolveHook() : reject(new Error(error)));
    child.stdin.end(JSON.stringify({ session_id: "parent", ...event }));
  });
  try {
    await hook({ hook_event_name: "PreToolUse", agent_id: "background-child" });
    await hook({ hook_event_name: "Notification", notification_type: "agent_completed" });
    assert.equal(calls.length, 0);
    await hook({ hook_event_name: "Notification", notification_type: "idle_prompt" });
    assert.equal(calls.at(-1).args.state, "idle");
    await hook({ hook_event_name: "Notification", notification_type: "elicitation_dialog" });
    assert.equal(calls.at(-1).args.state, "waiting");
    await hook({ hook_event_name: "PreToolUse" });
    assert.equal(calls.at(-1).args.state, "busy");
    await hook({ hook_event_name: "Stop" });
    assert.equal(calls.at(-1).args.state, "idle");
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
});
