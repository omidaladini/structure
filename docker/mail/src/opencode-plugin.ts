import { context, rpc } from "./common.js";
export default async function mailPlugin({ client }: any) {
  if (!process.env.STRUCTURE_MAIL_CONTEXT) return {};
  const ctx = await context();
  let session: string | undefined,
    waiting = false,
    busy = false;
  let pending = false;
  let startup = process.env.STRUCTURE_OPENCODE_BOOTSTRAP === "1";
  let created: string | undefined;
  const modelName = process.env.STRUCTURE_OPENCODE_MODEL || "openrouter/moonshotai/kimi-k3";
  const slash = modelName.indexOf("/");
  const model = { providerID: modelName.slice(0, slash), id: modelName.slice(slash + 1) };
  const timer = setInterval(async () => {
    if (pending || waiting || busy) return;
    pending = true;
    try {
      if (startup) {
        // Defer until plugin initialization has returned: SDK requests during
        // initialization can otherwise wait on the plugin itself.
        if (!session) {
          const response = await client.session.create({ body: { title: "Structure / " + (process.env.STRUCTURE_MAIL_APP || "Workspace"), model } });
          if (response.error || typeof response.data?.id !== "string" || !response.data.id) throw new Error("OpenCode session creation failed");
          created = String(response.data.id);
          if (!session || session === created) await bind(created);
        }
        if (created && session === created) {
          const response = await client.tui.publish({ body: { type: "tui.session.select", properties: { sessionID: created } } });
          if (response.error) throw new Error("OpenCode session selection failed");
        }
        startup = false;
        await rpc(ctx, "heartbeat", { delivery_error: null });
      }
      if (!session) return;
      const wake = await rpc(ctx, "wake");
      if (!wake) return;
      try {
        const response = await client.session.promptAsync({
          path: { id: session },
          body: { parts: [{ type: "text", text: wake.text }] },
        });
        if (response.error) throw new Error("OpenCode rejected notification");
        await rpc(ctx, "wake_result", { generation: wake.generation });
      } catch {
        await rpc(ctx, "wake_result", {
          generation: wake.generation,
          error: "OpenCode notification failed",
        });
      }
    } catch {
      if (startup) await rpc(ctx, "heartbeat", { delivery_error: "Preparing OpenCode chat; mail retained" }).catch(() => {});
    } finally {
      pending = false;
    }
  }, 1000);
  timer.unref();
  const bind = async (id: string) => {
    if (!id || id === session) return;
    session = id;
    waiting = false;
    busy = false;
    await rpc(ctx, "register_agent");
    await rpc(ctx, "state", { state: "idle", target: { session, adapter: "opencode-api" } });
  };
  return {
    "tool.execute.after": async (input: any, output: { output: string }) => {
      if (!session || input.sessionID !== session || waiting) return;
      try {
        const notice = await rpc(ctx, "tool_notice", {}, 1000);
        if (notice) output.output += `\n\n[Structure mailbox notification]\n${notice.text}`;
      } catch { /* A mailbox outage must not lose or delay the tool result. */ }
    },
    "chat.message": async (input: any) => {
      try {
        if (input.sessionID === session) return;
        const response = await client.session.get({ path: { id: input.sessionID } });
        if (response.data && !response.data.parentID) await bind(input.sessionID);
      } catch {}
    },
    event: async ({ event }: any) => {
      try {
        const props = event.properties || {};
        if (
          event.type === "session.created" ||
          event.type === "session.updated"
        ) {
          if (props.info?.parentID) return;
          if (!session || event.type === "session.created") {
            await bind(props.info?.id);
          }
        }
        if (event.type === "session.deleted" && props.info?.id === session) {
          session = undefined;
          waiting = false;
          busy = false;
          await rpc(ctx, "state", { state: "starting" });
          return;
        }
        if (props.sessionID !== session) return;
        if (
          event.type === "permission.asked" ||
          event.type === "question.asked"
        ) {
          waiting = true;
          await rpc(ctx, "state", { state: "waiting" });
        }
        if (
          event.type === "permission.replied" ||
          event.type === "question.replied" ||
          event.type === "question.rejected"
        )
          waiting = false;
        if (event.type === "session.status") {
          busy = props.status?.type !== "idle";
          await rpc(ctx, "state", {
            state: waiting ? "waiting" : busy ? "busy" : "idle",
          });
        }
        if (event.type === "session.idle") {
          busy = false;
          await rpc(ctx, "state", { state: waiting ? "waiting" : "idle" });
        }

      } catch {}
    },
  };
}
