import pty from "node-pty";
import xterm from "@xterm/headless";
import { writeTerminal } from "../../terminal.mjs";
export class InputGate {
  terminal: xterm.Terminal;
  draft = false;
  lastInput = 0;
  lastOutput = 0;
  parsing = 0;
  constructor(cols: number, rows: number) {
    this.terminal = new xterm.Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 100,
    });
  }
  input(data: string) {
    // Terminal replies and focus reports are not user edits.
    const user = data.replace(
      /\x1b\[[0-9;]*R|\x1b\[[?>0-9;]*c|\x1b\[\?[0-9;]+\$y|\x1b\[[IO]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g,
      "",
    );
    if (!user) return;
    this.lastInput = Date.now();
    // Be conservative about history, paste, deletion, and unknown key sequences.
    this.draft = !/[\r\n\x1b]$/.test(user);
  }
  output(data: string) {
    this.lastOutput = Date.now();
    this.parsing++;
    this.terminal.write(data, () => this.parsing--);
  }
  blockedReason(now = Date.now()): string | null {
    if (this.parsing || now - this.lastOutput < 350) return "Waiting for terminal to settle";
    if (now - this.lastInput < 700) return "Waiting for user input to settle";
    const b = this.terminal.buffer.active;
    for (let y = 0; y < this.terminal.rows; y++) {
      const text = b.getLine(b.baseY + y)?.translateToString(true) || "";
      if (/Back to bottom|enter\/esc latest/.test(text)) return "Viewing scrollback; return to the live prompt";
    }
    if (this.draft) return "Waiting for an empty composer after user editing";
    const line = b.getLine(b.baseY + b.cursorY)?.translateToString(true) || "";
    if (b.cursorX !== 2 || !/^› (?:Ask Codex to do anything)?\s*$/.test(line))
      return "Waiting for a recognized empty prompt";
    return null;
  }
  ready(now = Date.now()) { return this.blockedReason(now) === null; }

}
export function terminalChild(argv: string[], env: NodeJS.ProcessEnv) {
  const cols = process.stdout.columns || 80,
    rows = process.stdout.rows || 24;
  const gate = new InputGate(cols, rows);
  const child = pty.spawn(argv[0], argv.slice(1), {
    cols,
    rows,
    cwd: process.cwd(),
    env: env as Record<string, string>,
    name: process.env.TERM || "xterm-256color",
  });
  const wasRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let injecting = false;
  const queued: string[] = [];
  const input = (data: Buffer) => {
    const text = data.toString();
    gate.input(text);
    if (injecting) queued.push(text);
    else child.write(text);
  };
  process.stdin.on("data", input);
  let output = Promise.resolve();
  child.onData((data) => {
    gate.output(data);
    child.pause();
    output = output
      .then(() => writeTerminal(data))
      .finally(() => {
        try {
          child.resume();
        } catch {}
      });
  });
  const resize = () => {
    const w = process.stdout.columns || 80,
      h = process.stdout.rows || 24;
    gate.terminal.resize(w, h);
    child.resize(w, h);
  };
  process.stdout.on("resize", resize);
  const done = new Promise<number>((resolve) =>
    child.onExit(async ({ exitCode }) => {
      process.stdin.off("data", input);
      process.stdin.setRawMode(!!wasRaw);
      process.stdin.pause();
      process.stdout.off("resize", resize);
      await output.catch(() => {});
      gate.terminal.dispose();
      resolve(exitCode);
    }),
  );
  return {
    done,
    kill: (signal: string) => child.kill(signal),
    ready: () => gate.ready(),
    blockedReason: () => gate.blockedReason(),
    notify: async (text: string) => {
      if (injecting || !gate.ready()) return false;
      injecting = true;
      gate.lastInput = Date.now();
      try {
        // Codex treats a fast text+Enter burst as a paste. Submit separately, while
        // keeping human input ordered behind this one bounded notification.
        child.write("\x1b[200~" + text + "\x1b[201~");
        await new Promise((r) => setTimeout(r, 150));
        child.write("\r");
        await new Promise((r) => setTimeout(r, 50));
        return true;
      } finally {
        injecting = false;
        for (const data of queued.splice(0)) child.write(data);
      }
    },
  };
}
