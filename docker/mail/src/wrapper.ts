import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { context, rpc, sleep, errorText } from "./common.js";
import { terminalChild } from "./terminal-gate.js";
import { configure } from "./config.js";
const [harness, ...original] = process.argv.slice(2);
if (!process.env.STRUCTURE_MAIL_ADMIN)
  throw new Error("Mailbox service is not running");
const admin = await context(process.env.STRUCTURE_MAIL_ADMIN);
const directory = await mkdtemp(
  join(process.env.STRUCTURE_MAIL_DIR!, "agent-"),
);
const token = randomBytes(32).toString("hex");
const agent = process.env.STRUCTURE_AGENT_NAME || harness;
const target = {
  adapter:
    harness === "claude"
      ? "claude-hook"
      : harness === "codex"
        ? "codex-pty"
        : "opencode-api",
  pane: process.env.ZELLIJ_PANE_ID,
  zellijSession: process.env.ZELLIJ_SESSION_NAME,
};
const { run } = await rpc(admin, "register", { agent, harness, token, target });
const ctx = { socket: admin.socket, token, agent, harness, run, directory };
const file = join(directory, "context.json");
await writeFile(file, JSON.stringify(ctx), { mode: 0o600 });
await writeFile(join(directory, "signal"), "{}", { mode: 0o600 });
const configured =
  original[0] === harness
    ? await configure(harness, original, file, process.env)
    : { argv: original, env: process.env };
const env: NodeJS.ProcessEnv = {
  ...configured.env,
  STRUCTURE_MAIL_CONTEXT: file,
};
// Launcher/monitor credentials are not needed by the agent subprocess.
delete env.STRUCTURE_MAIL_ADMIN;
delete env.STRUCTURE_MAIL_MONITOR;
const terminal =
  harness === "codex" &&
  original[0] === "codex" &&
  process.stdin.isTTY &&
  process.stdout.isTTY
    ? terminalChild(configured.argv, env)
    : null;
const child = terminal
  ? null
  : spawn(configured.argv[0], configured.argv.slice(1), {
      env,
      stdio: "inherit",
    });
let active = true,
  polling = false;
const timer = setInterval(async () => {
  if (polling || !active) return;
  polling = true;
  try {
    await rpc(ctx, "heartbeat", harness === "codex" ? {
      delivery_error: terminal?.blockedReason() ?? (terminal ? null : "No interactive terminal for waking"),
    } : {});
    if (harness === "opencode") return; // Its plugin owns its native session/client.
    if (harness === "codex" && !terminal?.ready()) return;
    const wake = await rpc(ctx, "wake");
    if (!wake) return;
    try {
      if (harness === "claude") {
        const wakeId = randomUUID();
        await writeFile(
          join(directory, "signal"),
          JSON.stringify({
            run,
            text: wake.text,
            generation: wake.generation,
            wakeId,
          }),
          { mode: 0o600 },
        );
        let consumed = false;
        for (let i = 0; i < 25; i++) {
          consumed = await access(join(directory, `consumed-${wakeId}`)).then(() => true, () => false);
          if (consumed) break;
          await sleep(100);
        }
        if (!consumed) throw new Error("Claude wake hook did not consume the signal; mail retained");
      } else if (!(await terminal?.notify(wake.text)))
        throw new Error("Input changed; wake deferred");
      await rpc(ctx, "wake_result", { generation: wake.generation });
    } catch (error) {
      await rpc(ctx, "wake_result", {
        generation: wake.generation,
        error: errorText(error),
      });
    }
  } catch {
  } finally {
    polling = false;
  }
}, 1000);
process.on("SIGINT", () => {});
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  process.on(signal, () =>
    terminal ? terminal.kill(signal) : child?.kill(signal),
  );
const code = await (terminal?.done ??
  new Promise<number>((resolve) => {
    child!.on("error", (e) => {
      console.error(e.message);
      resolve(1);
    });
    child!.on("exit", (c, s) => resolve(c ?? (s === "SIGINT" ? 130 : 1)));
  }));
active = false;
clearInterval(timer);
try {
  await rpc(ctx, "unregister_agent");
} catch {}
await rm(directory, { recursive: true, force: true });
process.exitCode = code;
