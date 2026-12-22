import { hookActivity, publish } from "./activity.js";
import { readFile, open } from "node:fs/promises";
import { join } from "node:path";
import { context, rpc, instructions, errorText } from "./common.js";
import { reportState, lifecycleLog } from "./lifecycle.js";
const ctx = await context(process.argv[2]);
let raw = "";
for await (const c of process.stdin) {
  raw += c;
  if (raw.length > 1_000_000) process.exit(1);
}
const event = JSON.parse(raw);
const isClaude = ctx.harness === "claude";
try {
  if (!isClaude && (ctx as any).managedCodex) {
    const main = JSON.parse(await readFile(join(ctx.directory!, 'main-thread.json'), 'utf8').catch(() => '{}'));
    if (main.id && event.session_id !== main.id) process.exit(0);
    if (!['SessionStart', 'PostToolUse', 'PostToolUseFailure'].includes(event.hook_event_name)) process.exit(0);
  }
  // Background subagents share these hooks, but do not own the parent TUI state.
  if (isClaude && event.agent_id) {
    await lifecycleLog(ctx, { event: event.hook_event_name, result: "ignored-subagent" });
    process.exit(0);
  }
  if (!(ctx as any).managedCodex)
    for (const item of hookActivity(event)) await publish(ctx, item);
  if (["PostToolUse", "PostToolUseFailure"].includes(event.hook_event_name)) {
    // A completed tool is a safe context boundary, not an idle transition.
    // Do not overwrite lifecycle state or fetch/acknowledge the inbox here.
    const notice = await rpc(ctx, "tool_notice", {}, 1000);
    if (notice) console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event.hook_event_name,
        additionalContext: notice.text,
      },
    }));
  } else if (isClaude && event.hook_event_name === "CwdChanged") {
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
      await reportState(ctx, "busy", {}, "FileChanged");
      console.error(signal.text);
      process.exitCode = 2;
    }
  } else {
    const kind = event.hook_event_name;
    if (kind === "Notification" && !["idle_prompt", "elicitation_dialog", "elicitation_url_dialog"].includes(event.notification_type)) {
      await lifecycleLog(ctx, { event: kind, notification: event.notification_type, result: "ignored-notification" });
      process.exit(0);
    }
    const state =
      kind === "SessionEnd"
        ? "offline"
        : kind === "Notification" && event.notification_type === "idle_prompt"
          ? "idle"
        : kind === "PermissionRequest" || kind === "Notification"
          ? "waiting"
          : kind === "Stop" || kind === "SessionStart"
            ? "idle"
            : "busy";
    const target: Record<string, unknown> = { session: event.session_id };
    const socket = process.env.CODEX_APP_SERVER_CONTROL_SOCKET;
    if (socket) target.socket = socket;
    if (!(ctx as any).managedCodex) {
      if (kind === "SessionStart") await rpc(ctx, "register_agent");
      await reportState(ctx, state, target, kind === "Notification" ? `Notification:${event.notification_type}` : kind);
    }
    if (kind === "SessionStart") {
      const specific: Record<string, unknown> = {
        hookEventName: "SessionStart",
        additionalContext: `Your Structure mailbox is ${ctx.agent}. ${instructions}`,
      };
      if (isClaude) specific.watchPaths = [join(ctx.directory!, "signal")];
      console.log(JSON.stringify({ hookSpecificOutput: specific }));
    }
  }
} catch (error) {
  await lifecycleLog(ctx, { event: event.hook_event_name, result: "error", error: errorText(error) });
  /* An unavailable mailbox must never block the user's session. */
}
