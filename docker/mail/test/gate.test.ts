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
