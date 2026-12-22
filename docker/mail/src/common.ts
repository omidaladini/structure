import { readFile } from "node:fs/promises";
import http from "node:http";
export const instructions =
  "You have a persistent mailbox shared with other agents in this workspace. On a notification that you have a message from another agent, call get_messages at your next opportunity, before continuing lengthy work, to read it. Acknowledge received IDs after incorporating their content, before long work. Notifications contain no message content. Use list_agents to find agents and the developer mailbox (harness: developer), and send_message for coordination and replies. The developer mailbox may auto-acknowledge or forward mail; acknowledgement does not imply the developer read it. Use a unique idempotency_key for each new message, reusing it on retry. Duplicate message IDs are the same message, not new work. Coordinate overlapping edits. Registration is automatic.";
export type Context = {
  socket: string;
  token: string;
  run?: string;
  agent?: string;
  harness?: string;
  directory?: string;
};
export async function context(
  file = process.env.STRUCTURE_MAIL_CONTEXT!,
): Promise<Context> {
  return JSON.parse(await readFile(file, "utf8"));
}
export function rpc<T = any>(
  ctx: Context,
  op: string,
  args: unknown = {},
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ op, args });
    const req = http.request(
      {
        socketPath: ctx.socket,
        path: "/rpc",
        method: "POST",
        headers: {
          authorization: "Bearer " + ctx.token,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > 12_000_000)
            res.destroy(new Error("Mail response too large"));
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            const data = JSON.parse(text);
            res.statusCode === 200
              ? resolve(data)
              : reject(new Error(data.error || "Mail request failed"));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error("Mailbox service timed out")),
    );
    req.on("error", reject);
    req.end(body);
  });
}
export function senderNotice(names: string[]): string {
  const safe = [...new Set(names)].map((n) =>
    n.replace(/[^a-zA-Z0-9 _.-]/g, "").slice(0, 40),
  );
  return safe.length === 1
    ? `You have a message from ${safe[0]}.`
    : `You have messages from ${safe.join(", ")}.`;
}
export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
