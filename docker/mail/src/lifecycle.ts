import { appendFile, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { context, errorText, rpc, type Context } from "./common.js";
import type { Store } from "./store.js";

type StateReport = { state: string; target: Record<string, unknown>; order: string };
export async function lifecycleLog(ctx: Context, details: Record<string, unknown>) {
  if (!ctx.directory) return;
  const file = join(ctx.directory, "lifecycle-events.jsonl");
  try {
    if (((await stat(file).catch(() => null))?.size || 0) > 131072)
      await rename(file, file + ".previous").catch(() => {});
    await appendFile(file, JSON.stringify({ time: new Date().toISOString(), ...details }) + "\n", { mode: 0o600 });
  } catch { /* Diagnostics must not block the harness. */ }
}

// Persist before reporting. If the single hook RPC fails, the daemon retries
// this exact transition; heartbeats alone cannot recover a lost Stop event.
export async function reportState(ctx: Context, state: string, target: Record<string, unknown>, event: string) {
  const order = new Date().toISOString() + "-" + randomUUID();
  const report: StateReport = { state, target: { ...target, lifecycle_event: event }, order };
  const file = join(ctx.directory!, "state-event-" + order + ".json");
  try {
    await writeFile(file + ".tmp", JSON.stringify(report), { mode: 0o600 });
    await rename(file + ".tmp", file);
    await lifecycleLog(ctx, { event, state, order, result: "queued" });
  } catch (error) {
    await lifecycleLog(ctx, { event, state, order, result: "queue-error", error: errorText(error) });
  }
  try {
    await rpc(ctx, "state", report, 1500);
    await rm(file, { force: true }).catch(() => {});
    await lifecycleLog(ctx, { event, state, order, result: "reported" });
  } catch (error) {
    await lifecycleLog(ctx, { event, state, order, result: "deferred", error: errorText(error) });
  }
}

export async function flushLifecycle(root: string, store: Store) {
  for (const name of await readdir(root)) {
    if (!name.startsWith("agent-")) continue;
    const directory = join(root, name);
    try {
      const files = (await readdir(directory)).filter(f => /^state-event-.*\.json$/.test(f)).sort();
      if (!files.length) continue;
      const ctx = await context(join(directory, "context.json"));
      const caller = await store.caller(ctx.token);
      if (caller.id !== ctx.run) continue;
      for (const file of files) {
        let report: StateReport;
        try { report = JSON.parse(await readFile(join(directory, file), "utf8")); }
        catch (error: any) { if (error.code === "ENOENT") continue; throw error; }
        await store.state(caller.id, report);
        await rm(join(directory, file), { force: true });
        await lifecycleLog(ctx, { event: report.target.lifecycle_event, state: report.state, order: report.order, result: "replayed" });
      }
    } catch { /* A paused/expired run or service failure retains its reports. */ }
  }
}
