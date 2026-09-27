import { emitKeypressEvents } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { context, rpc, errorText } from "./common.js";
import { writeTerminal } from "../../terminal.mjs";
const ctx = process.env.STRUCTURE_MAIL_MONITOR
  ? await context(process.env.STRUCTURE_MAIL_MONITOR)
  : null;
if (!ctx) {
  console.log(
    "Mailbox service is not running. Restart this container with Structure to enable it.",
  );
  process.exit(0);
}
const clean = (s: string) =>
  stripVTControlCharacters(s)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replaceAll("\t", "    ");
function wrap(s: string, width: number) {
  const rows: string[] = [];
  for (const paragraph of clean(s).split("\n")) {
    let line = "",
      used = 0;
    for (const { segment } of new Intl.Segmenter().segment(paragraph)) {
      const n = stringWidth(segment);
      if (used + n > width) {
        rows.push(line);
        line = "";
        used = 0;
      }
      line += segment;
      used += n;
    }
    rows.push(line);
  }
  return rows;
}
let messages: any[] = [],
  agents: any[] = [],
  error = "",
  offset = 0,
  follow = true,
  filter = "",
  busy = false,
  dirty = false,
  closed = false;
let previous: string[] = [];
async function draw() {
  if (closed) return;
  if (busy) {
    dirty = true;
    return;
  }
  busy = true;
  try {
    const width = Math.max(20, process.stdout.columns || 80),
      height = Math.max(8, process.stdout.rows || 24);
    const lines: string[] = [];
    const fit = (s: string) => wrap(s, width - 2)[0] || "";
    const body: string[] = [];
    for (const m of [...messages].reverse()) {
      if (filter && m.sender !== filter && m.recipient !== filter) continue;
      body.push(
        `\x1b[1;38;5;183m${fit(`${new Date(m.created_at).toLocaleTimeString()}  ${m.sender} -> ${m.recipient}  [${m.ack_at ? "acknowledged" : "pending"}]`)}\x1b[0m`,
      );
      body.push(...wrap(m.body, width - 4).map((s) => "  " + s));
      body.push("");
    }
    if (!body.length)
      body.push(error || "No messages yet. Communications will appear here.");
    const available = height - 6,
      max = Math.max(0, body.length - available);
    offset = follow ? max : Math.max(0, Math.min(offset, max));
    lines.push(
      "\x1b[1;38;5;183mMAILBOX\x1b[0m  " +
        (follow ? "LIVE" : "SCROLL") +
        "  " +
        (filter || "all agents"),
    );
    lines.push(
      fit(
        agents.map((a) => `${a.label}: ${a.status} (${a.pending})`).join(" | "),
      ),
    );
    const pending = agents.filter(a => a.pending > 0);
    lines.push(fit(pending.length
      ? pending.map(a => `${a.label}: ${a.delivery_error || (
        a.status === "idle" ? "awaiting pickup" : "waiting for " + a.status
      )}`).join(" | ")
      : "No pending mail"));
    lines.push("\x1b[38;5;60m" + "─".repeat(width - 1) + "\x1b[0m");
    lines.push(...body.slice(offset, offset + available));
    while (lines.length < height - 2) lines.push("");
    lines.push(
      fit(
        error
          ? `Connection: ${error}`
          : "Read-only view · viewing does not acknowledge messages",
      ),
    );
    lines.push(
      fit(
        "Up/Down PgUp/PgDn scroll | End live | 0 all 1 Claude 2 Codex 3 OpenCode",
      ),
    );
    let text = "";
    lines.forEach((line, i) => {
      if (line !== previous[i]) text += `\x1b[${i + 1};1H\x1b[2K${line}`;
    });
    if (text) await writeTerminal("\x1b[?2026h" + text + "\x1b[0m\x1b[?2026l");
    previous = lines;
  } finally {
    busy = false;
    if (dirty) {
      dirty = false;
      void draw();
    }
  }
}
let loading = false;
async function older() {
  if (loading || !messages.length) return;
  loading = true;
  try {
    const old = await rpc<any[]>(ctx!, "history", {
      limit: 100,
      before: messages.at(-1).ordinal,
    });
    messages.push(...old);
    offset = 0;
    follow = false;
  } catch (e) {
    error = errorText(e);
  } finally {
    loading = false;
    void draw();
  }
}
async function refresh() {
  if (loading || closed) return;
  loading = true;
  try {
    const [latest, list] = await Promise.all([
      rpc<any[]>(ctx!, "history", { limit: 100 }),
      rpc<any[]>(ctx!, "list_agents"),
    ]);
    agents = list;
    messages = follow
      ? latest
      : [
          ...latest,
          ...messages.filter((m) => !latest.some((n) => n.id === m.id)),
        ];
    error = "";
  } catch (e) {
    error = errorText(e);
  } finally {
    loading = false;
    void draw();
  }
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
emitKeypressEvents(process.stdin);
process.stdin.resume();
process.stdin.on("keypress", (_, key) => {
  if (key.ctrl && key.name === "c") return; // Keep the monitor available; Ctrl+Y q leaves All.
  const page = Math.max(3, (process.stdout.rows || 24) - 6);
  if (key.name === "up") {
    follow = false;
    offset--;
  }
  if (key.name === "down") {
    follow = false;
    offset++;
  }
  if (key.name === "pageup") {
    follow = false;
    if (offset === 0) void older();
    else offset -= page;
  }
  if (key.name === "pagedown") {
    follow = false;
    offset += page;
  }
  if (key.name === "home") {
    follow = false;
    offset = 0;
  }
  if (key.name === "end") {
    follow = true;
  }
  if (["0", "1", "2", "3"].includes(key.name)) {
    filter = ["", "claude", "codex", "opencode"][Number(key.name)];
    follow = true;
  }
  void draw();
});
process.stdout.on("resize", () => {
  previous = [];
  void draw();
});
await writeTerminal("\x1b[?1049h\x1b[2J\x1b[?25l");
await refresh();
const timer = setInterval(refresh, 1000);
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    closed = true;
    clearInterval(timer);
    process.exit(0);
  });
