import { z } from "zod";
import { rpc, type Context } from "./common.js";

export const harness = z.enum(["claude", "codex", "opencode"]);
export const kinds = z.enum([
  "message",
  "summary",
  "plan",
  "turn.started",
  "turn.finished",
  "turn.failed",
  "tool.started",
  "tool.finished",
  "tool.failed",
  "waiting",
]);
export const activity = z
  .object({
    kind: kinds,
    tool: z.string().max(128).optional(),
    text: z.string().max(4096).optional(),
  })
  .strict();
export type Activity = z.infer<typeof activity>;
export const peekSchema = {
  target: harness,
  limit: z.number().int().min(1).max(50).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  after: z
    .string()
    .regex(/^\d{1,18}$/)
    .optional(),
};
export const watchSchema = {
  action: z.enum(["list", "set", "remove"]),
  target: harness.optional(),
  rule: z.string().trim().min(1).max(256).optional(),
};

// Only structured public events cross this boundary. Never serialize whole
// protocol items, transcript files, tool arguments or raw reasoning blocks.
export function codexActivity(method: string, p: any): Activity | undefined {
  if (method === "turn/started") return { kind: "turn.started" };
  if (method === "turn/completed")
    return {
      kind: p.turn?.status === "completed" ? "turn.finished" : "turn.failed",
    };
  if (method === "turn/plan/updated")
    return {
      kind: "plan",
      text: p.plan?.map((s: any) => s.status + " " + s.step).join("\n"),
    };
  const end = method === "item/completed";
  if (!end && method !== "item/started") return;
  const i = p.item;
  if (!i) return;
  if (i.type === "agentMessage" || i.type === "plan")
    return end && i.text
      ? { kind: i.type === "plan" ? "plan" : "message", text: i.text }
      : undefined;
  if (i.type === "reasoning")
    return end && i.summary?.length
      ? { kind: "summary", text: i.summary.join("\n") }
      : undefined;
  if (
    ![
      "commandExecution",
      "fileChange",
      "mcpToolCall",
      "dynamicToolCall",
      "webSearch",
      "collabAgentToolCall",
      "imageView",
      "imageGeneration",
    ].includes(i.type)
  )
    return;
  if (i.server === "structure_mail") return;
  const failed =
    ["failed", "declined", "error"].includes(i.status) ||
    !!i.exitCode ||
    i.success === false;
  return {
    kind: !end ? "tool.started" : failed ? "tool.failed" : "tool.finished",
    tool: i.type === "commandExecution" ? "shell" : i.tool || i.type,
    text:
      i.type === "commandExecution"
        ? end
          ? i.aggregatedOutput
          : i.command
        : i.type === "fileChange"
          ? i.changes?.map((f: any) => f.path).join("\n")
          : undefined,
  };
}

export function hookActivity(e: any): Activity[] {
  switch (e.hook_event_name) {
    case "UserPromptSubmit":
      return [{ kind: "turn.started" }];
    case "PermissionRequest":
      return [{ kind: "waiting" }];
    case "Stop":
      return e.last_assistant_message
        ? [
            { kind: "message", text: e.last_assistant_message },
            { kind: "turn.finished" },
          ]
        : [{ kind: "turn.finished" }];
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (e.tool_name?.includes("structure_mail")) return [];
      const start = e.hook_event_name === "PreToolUse";
      const shell = /^(bash|shell)$/i.test(e.tool_name);
      return [
        {
          kind: start
            ? "tool.started"
            : e.hook_event_name === "PostToolUse"
              ? "tool.finished"
              : "tool.failed",
          tool: shell ? "shell" : e.tool_name,
          text: shell
            ? start
              ? e.tool_input?.command
              : e.tool_response?.stdout || e.tool_response?.stderr
            : e.tool_input?.file_path,
        },
      ];
    }
    default:
      return [];
  }
}

export async function publish(ctx: Context, event?: Activity) {
  if (!event) return;
  const text =
    typeof event.text === "string"
      ? event.text.slice(0, 4096).replaceAll("\0", "").replace(/[\uD800-\uDFFF]/gu, "�")
      : undefined;
  await rpc(
    ctx,
    "activity",
    { kind: event.kind, tool: event.tool?.slice(0, 128), text },
    750,
  ).catch(() => {});
}
