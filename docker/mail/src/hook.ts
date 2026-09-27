import { readFile, open } from "node:fs/promises";
import { join } from "node:path";
import { context, rpc, instructions } from "./common.js";
const ctx = await context(process.argv[2]);
let raw = "";
for await (const c of process.stdin) {
  raw += c;
  if (raw.length > 1_000_000) process.exit(1);
}
const event = JSON.parse(raw);
const isClaude = ctx.harness === "claude";
try {
  if (isClaude && event.hook_event_name === "CwdChanged") {
    // Claude replaces the dynamic watch list on every cwd change, even when
    // no hook provides a replacement. Keep this absolute signal path watched.
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "CwdChanged",
        watchPaths: [join(ctx.directory!, "signal")],
      },
    }));
    await rpc(ctx, "wake_ready", {}, 1500);
  } else if (event.hook_event_name === "FileChanged") {
    // Deduplicate filesystem events without treating a notice as message receipt.
    const signal = JSON.parse(
      await readFile(join(ctx.directory!, "signal"), "utf8"),
    );
    if (signal.run === ctx.run && typeof signal.text === "string" &&
        /^[0-9a-f-]{36}$/.test(signal.wakeId || "")) {
      // One atomic claim per wake; a killed hook cannot strand a shared lock.
      const claim = await open(join(ctx.directory!, `consumed-${signal.wakeId}`), "wx", 0o600);
      await claim.close();
      await rpc(ctx, "state", { state: "busy" }, 1500).catch(() => {});
      console.error(signal.text);
      process.exitCode = 2;
    }
  } else {
    const kind = event.hook_event_name;
    const state =
      kind === "SessionEnd"
        ? "offline"
        : kind === "PermissionRequest" || kind === "Notification"
          ? "waiting"
          : kind === "Stop" || kind === "SessionStart"
            ? "idle"
            : "busy";
    const target: Record<string, unknown> = { session: event.session_id };
    const socket = process.env.CODEX_APP_SERVER_CONTROL_SOCKET;
    if (socket) target.socket = socket;
    if (kind === "SessionStart") await rpc(ctx, "register_agent");
    await rpc(ctx, "state", { state, target });
    if (kind === "SessionStart") {
      const specific: Record<string, unknown> = {
        hookEventName: "SessionStart",
        additionalContext: `Your Structure mailbox is ${ctx.agent}. ${instructions}`,
      };
      if (isClaude) specific.watchPaths = [join(ctx.directory!, "signal")];
      console.log(JSON.stringify({ hookSpecificOutput: specific }));
    }
  }
} catch {
  /* An unavailable mailbox must never block the user's session. */
}
