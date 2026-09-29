import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/opencode-plugin.js";

test("OpenCode appends notices to the owning busy session, preserves output, and defers dialogs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mail-opencode-"));
  const socket = join(directory, "mail.sock");
  let notices = 0, unavailable = false;
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const { op } = JSON.parse(raw);
    if (op === "tool_notice") {
      notices++;
      if (unavailable) { res.writeHead(400); res.end('{"error":"offline"}'); return; }
      res.end('{"text":"You have a message from Claude."}');
    } else res.end('{"ok":true}');
  });
  await new Promise<void>(r => server.listen(socket, r));
  const file = join(directory, "context.json");
  await writeFile(file, JSON.stringify({ socket, token: "test" }));
  const previous = process.env.STRUCTURE_MAIL_CONTEXT;
  process.env.STRUCTURE_MAIL_CONTEXT = file;
  const hooks = await plugin({ client: {} });
  const event = (type: string, properties: object) => hooks.event!({ event: { type, properties } });
  try {
    await event("session.created", { info: { id: "parent" } });
    await event("session.status", { sessionID: "parent", status: { type: "busy" } });
    const output = { output: "original result" };
    await hooks["tool.execute.after"]!({ sessionID: "child" }, output);
    assert.equal(notices, 0);
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, output);
    assert.equal(output.output, "original result\n\n[Structure mailbox notification]\nYou have a message from Claude.");
    await event("permission.asked", { sessionID: "parent" });
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, output);
    assert.equal(notices, 1);
    await event("permission.replied", { sessionID: "parent" });
    unavailable = true;
    const failed = { output: "tool failed with its own error" };
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, failed);
    assert.equal(notices, 2);
    assert.equal(failed.output, "tool failed with its own error");
  } finally {
    await event("session.deleted", { info: { id: "parent" } });
    if (previous === undefined) delete process.env.STRUCTURE_MAIL_CONTEXT;
    else process.env.STRUCTURE_MAIL_CONTEXT = previous;
    await new Promise<void>(r => server.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
});
