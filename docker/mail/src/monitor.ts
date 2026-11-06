import { DeveloperMenu, routingLabel } from "./developer-menu.js";
import type { DeveloperSettings } from "./developer.js";
import { monitorInput } from "./monitor-input.js";
import { MailView, wrap, type Message } from "./monitor-view.js";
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
const view = new MailView();
const menu = new DeveloperMenu();
let developer: DeveloperSettings | undefined, saving = false;
let agents: any[] = [], error = "", busy = false, dirty = false, closed = false;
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
    const body = view.layout(width, height - 6);
    if (!body.length) body.push(error || "No messages yet. Communications will appear here.");
    lines.push(
      "\x1b[1;38;5;183mMAILBOX\x1b[0m  " +
        (view.follow ? "LIVE" : "SCROLL") +
        "  " +
        (view.filter || "all agents"),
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
    lines.push(...body);
    if (menu.open && developer) {
      lines.splice(0, lines.length, ...menu.lines(developer, agents, height - 2).slice(0, height - 2).map(fit));
    }
    while (lines.length < height - 2) lines.push("");
    lines.push(
      fit(
        error
          ? `Connection: ${error}`
          : saving ? "Saving..." : developer
            ? `${developer.label}: ${routingLabel(developer)} | [M] settings [4] inbox`
            : "Viewing does not acknowledge agent messages",
      ),
    );
    lines.push(
      fit(
        menu.open ? "Telegram setup: telegram.bot_token + telegram.chat_id in secrets.yaml" : "M settings | 0 all 1 Claude 2 Codex 3 OpenCode 4 developer | Arrows/PgUp/PgDn",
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
let refreshing = false, loadingOlder = false, oldestReached = false;
let olderLines = 0, olderRevision = 0;
async function older(lines: number) {
  if (oldestReached || !view.messages.length) return;
  olderLines = loadingOlder ? olderLines + lines : lines;
  olderRevision = view.revision;
  if (loadingOlder) return;
  loadingOlder = true;
  try {
    const old = await rpc<Message[]>(ctx!, "history", {
      limit: 100, before: view.messages[0].ordinal,
    });
    oldestReached = old.length === 0;
    view.merge(old);
    // Preserve navigation performed while the request was in flight.
    if (olderRevision === view.revision) view.move(-olderLines);
    error = "";
  } catch (e) { error = errorText(e); }
  finally { loadingOlder = false; void draw(); }
}
async function refresh() {
  if (refreshing || closed) return;
  refreshing = true;
  try {
    const [latest, list, settings] = await Promise.all([
      rpc<Message[]>(ctx!, "history", { limit: 100 }),
      rpc<any[]>(ctx!, "list_agents"),
      rpc<DeveloperSettings>(ctx!, "developer_settings"),
    ]);
    agents = list;
    developer = settings;
    if (view.follow && !loadingOlder) oldestReached = false;
    view.merge(latest, view.follow && !loadingOlder);
    error = "";
  } catch (e) { error = errorText(e); }
  finally { refreshing = false; void draw(); }
}
function scroll(lines: number) {
  if (menu.open) return;
  const atTop = view.offset === 0;
  view.move(lines);
  if (lines < 0 && atTop) void older(-lines);
  void draw();
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const input = monitorInput(key => {
  if (key.ctrl && key.name === "c") return;
  if (menu.open && developer) {
    if (saving) return;
    const action = menu.key(key, developer, agents);
    if (action) {
      saving = true;
      void (async () => {
        try {
          if ('retry' in action) await rpc(ctx!, 'retry_developer_mail');
          else developer = await rpc(ctx!, 'configure_developer', action);
          menu.choosingAgent = false;
          error = '';
        } catch (e) { error = errorText(e); }
        finally { saving = false; void draw(); }
      })();
    }
    void draw();
    return;
  }
  if (key.name === 'm' && developer) { menu.open = true; void draw(); return; }
  if (key.name === '4' && developer) { view.select(developer.id); void draw(); return; }
  const page = Math.max(3, (process.stdout.rows || 24) - 6);
  if (key.name === "up") scroll(-1);
  else if (key.name === "down") scroll(1);
  else if (key.name === "pageup") scroll(-page);
  else if (key.name === "pagedown") scroll(page);
  else if (key.name === "home") view.home();
  else if (key.name === "end") view.end();
  else if (["0", "1", "2", "3"].includes(key.name || ""))
    view.select(["", "claude", "codex", "opencode"][Number(key.name)]);
  else return;
  void draw();
}, scroll);
process.stdin.on("data", input);
process.stdin.resume();
process.stdout.on("resize", () => {
  previous = [];
  void draw();
});
await writeTerminal("\x1b[?1049h\x1b[2J\x1b[?25l\x1b[?1000h\x1b[?1006h");
await refresh();
const timer = setInterval(refresh, 1000);
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  process.on(signal, async () => {
    closed = true;
    clearInterval(timer);
    await writeTerminal("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    process.exit(0);
  });
