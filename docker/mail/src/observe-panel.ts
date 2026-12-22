import { emitKeypressEvents } from "node:readline";
import { context, rpc, errorText } from "./common.js";

const file = process.env.STRUCTURE_MAIL_MONITOR;
if (!file || !process.stdin.isTTY) {
  console.log(
    "Observe requires the Structure mailbox and an interactive terminal.",
  );
  process.exit(0);
}
const ctx = await context(file);
type Row = {
  observer: string;
  target: string;
  peek: boolean;
  watch: boolean;
  rule: string | null;
  pending: string | null;
};
let rows: Row[] = [];
let index = 0,
  column = 0,
  revision = 0;
let error = "",
  previous = "";
const permissions = ["peek", "watch"] as const;
function draw() {
  const width = Math.max(12, (process.stdout.columns || 80) - 1);
  const height = process.stdout.rows || 24;
  const lines: string[] = [];
  const line = (s: string, color = "0") =>
    lines.push(
      "\x1b[" +
        color +
        "m" +
        s.replace(/[^ -~]/g, " ").slice(0, width) +
        "\x1b[0m\x1b[K",
    );
  const current = rows[index];
  line(" OBSERVE   /   access controls", "1;38;5;183");
  line(" Observer -> Target      Peek  Watch", "2");
  const count = Math.max(1, height - 7);
  const first = Math.max(0, index - count + 1);
  for (const [i, row] of rows.entries()) {
    if (i < first || i >= first + count) continue;
    const boxes = permissions.map((key, j) => {
      const box = "[" + (row[key] ? "x" : " ") + "]";
      return i === index && j === column ? ">" + box + "<" : " " + box + " ";
    });
    line(
      " " +
        row.observer.padEnd(8) +
        " -> " +
        row.target.padEnd(10) +
        boxes.join(" ") +
        (row.pending ? "  pending" : row.rule ? "  active" : ""),
      i === index ? "1;38;5;225;48;5;54" : "0",
    );
  }
  if (current) {
    line("");
    line(
      column
        ? " Watch wakes on matching events."
        : " Peek shares logs from now on.",
    );
    line(
      column
        ? " Off cancels the subscription."
        : " Off erases this pair's log.",
      "2",
    );
    line(
      " Rule  " +
        (current.rule || (current.watch ? "waiting for observer" : "disabled")),
      "38;5;117",
    );
  }
  line(
    error || " Arrows move   Space toggles   Ctrl+Y then 1-5 switches tabs",
    error ? "31" : "2",
  );
  const frame = "\x1b[H" + lines.slice(0, height).join("\r\n") + "\x1b[J";
  if (frame !== previous) process.stdout.write(frame);
  previous = frame;
}
async function refresh() {
  const stamp = revision;
  try {
    const data = await rpc(ctx, "observation_panel");
    if (stamp !== revision) return;
    rows = data;
    error = "";
  } catch (e) {
    error = errorText(e);
  }
  draw();
}
let queue = Promise.resolve();
emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
process.stdout.write("\x1b[?1049h\x1b[?25l");
process.on("exit", () => {
  process.stdin.setRawMode(false);
  process.stdout.write("\x1b[?25h\x1b[?1049l");
});
process.stdout.on("resize", () => {
  previous = "";
  draw();
});
process.stdin.on("keypress", (_, key) => {
  if (key.ctrl && key.name === "c") process.exit(0);
  if (!rows.length) return;
  switch (key.name) {
    case "up":
      index = (index + rows.length - 1) % rows.length;
      break;
    case "down":
      index = (index + 1) % rows.length;
      break;
    case "left":
    case "right":
      column = 1 - column;
      break;
    case "space": {
      const i = index,
        { observer, target } = rows[i],
        permission = permissions[column];
      queue = queue.then(async () => {
        try {
          rows[i] = await rpc(ctx, "observation_toggle", {
            observer,
            target,
            permission,
          });
          revision++;
          error = "";
        } catch (e) {
          error = errorText(e);
        }
        draw();
      });
      break;
    }
  }
  draw();
});
await refresh();
setInterval(refresh, 2000);
