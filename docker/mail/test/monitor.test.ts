import test from "node:test";
import assert from "node:assert/strict";
import { monitorInput } from "../src/monitor-input.js";
import { MailView, type Message } from "../src/monitor-view.js";
const message = (i: number): Message => ({id: String(i), ordinal: String(i), sender: "claude", recipient: "codex", body: `MESSAGE ${i}\n` + "line\n".repeat(4), created_at: "2026-09-27T12:00:00Z", ack_at: null});
test("fragmented mouse reports scroll without triggering numeric filter shortcuts", () => {
  const keys: string[] = [], moves: number[] = [];
  const input = monitorInput(key => keys.push(key.name || ""), n => moves.push(n));
  const events = Buffer.from("\x1b[<64;123;31M\x1b[<65;10;20M\x1b[<0;3;1M\x1b[<0;3;1m\x1b[A\x1b[6~2");
  for (const byte of events) input(Buffer.from([byte]));
  assert.deepEqual(moves, [-3, 3]);
  assert.deepEqual(keys, ["up", "pagedown", "2"]);
  input(Buffer.from([27, 91, 77, 96, 40, 40]));
  assert.deepEqual(moves, [-3, 3, -3]);
});
test("refresh and older history preserve the visible message; pages stay ordered and deduplicated", () => {
  const view = new MailView();
  view.merge([message(4), message(3), message(2)]);
  view.layout(80, 6); view.home();
  const before = view.layout(80, 6);
  view.merge([message(1)]);
  assert.deepEqual(view.layout(80, 6), before);
  view.merge([message(5), message(4), message(3)]);
  assert.deepEqual(view.layout(80, 6), before);
  assert.deepEqual(view.messages.map(m => m.id), ["1", "2", "3", "4", "5"]);
  view.move(-6);
  assert.notDeepEqual(view.layout(80, 6), before);
  view.end(); assert(view.layout(80, 6).join("\n").includes("line"));
});
test("rapid navigation clamps at bounds and resumes live following only on End", () => {
  const view = new MailView(); view.merge(Array.from({length: 10}, (_, i) => message(i)));
  view.layout(80, 8); view.move(-10000); view.move(1);
  assert.equal(view.offset, 1);
  const before = view.layout(80, 8);
  view.merge([message(10)]); assert.deepEqual(view.layout(80, 8), before);
  view.end(); view.merge([message(11)]); assert(view.follow); assert(view.offset > 1);
});

test("standalone Escape closes menus without needing a second keystroke", async () => {
  const keys: string[] = [];
  const input = monitorInput(key => keys.push(key.name || ''), () => {});
  input(Buffer.from('\x1b'));
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(keys, ['escape']);
});
