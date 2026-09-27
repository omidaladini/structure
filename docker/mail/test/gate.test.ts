import test from "node:test";
import assert from "node:assert/strict";
import { InputGate } from "../src/terminal-gate.js";
import { senderNotice } from "../src/common.js";
const settle = () => new Promise((r) => setTimeout(r, 20));
test("Codex input gate requires an empty prompt and rejects drafts, dialogs, busy rendering, and recent typing", async () => {
  const gate = new InputGate(80, 24);
  gate.output("\x1b[2J\x1b[22;1H› Ask Codex to do anything\x1b[22;3H");
  await settle();
  assert(gate.ready(Date.now() + 1000));
  gate.input("a");
  assert(!gate.ready(Date.now() + 1000));
  gate.input("\x1b[A");
  assert(!gate.ready(Date.now() + 1000));
  gate.input("\r");
  assert(!gate.ready());
  assert(gate.ready(Date.now() + 1000));
  gate.output("\x1b[2J\x1b[22;1H› 1. Approve\x1b[22;3H");
  await settle();
  assert(!gate.ready(Date.now() + 1000));
  gate.output("\x1b[2J\x1b[22;1H› my unsent draft\x1b[22;3H");
  await settle();
  assert(!gate.ready(Date.now() + 1000));
  gate.terminal.dispose();
});
test("notifications contain only bounded sender names, never terminal controls", () => {
  assert.equal(
    senderNotice(["Claude", "Claude"]),
    "You have a message from Claude.",
  );
  assert.equal(
    senderNotice(["Claude", "OpenCode"]),
    "You have messages from Claude, OpenCode.",
  );
  assert(!senderNotice(["bad\x1b[2J\nname"]).includes("\x1b"));
});

test("scrollback defers wake and Escape releases the edit latch only at an empty live prompt", async () => {
  const gate = new InputGate(100, 24);
  gate.output("\x1b[2J\x1b[20;1H↓ Back to bottom · esc\x1b[22;1H› Ask Codex to do anything\x1b[22;3H");
  gate.input("\x1b[5~");
  await settle();
  assert.match(gate.blockedReason(Date.now() + 1000)!, /scrollback/);
  gate.input("\x1b");
  assert(!gate.ready(Date.now() + 1000), "must still wait for scrollback to close");
  gate.output("\x1b[2J\x1b[22;1H› Ask Codex to do anything\x1b[22;3H");
  await settle();
  assert(gate.ready(Date.now() + 1000));
  gate.output("\x1b[2J\x1b[22;1H› unfinished draft\x1b[22;3H");
  gate.input("\x1b");
  await settle();
  assert(!gate.ready(Date.now() + 1000), "Escape must not allow overwriting an existing draft");
  gate.terminal.dispose();
});
