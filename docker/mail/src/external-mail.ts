import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.js";

const page = z.object({
  after: z.string().regex(/^\d{1,19}$/).default("0"),
  limit: z.number().int().min(1).max(10).default(5),
}).strict();

// A mailbox address persists across daemon generations. It has no process,
// heartbeat, registration token or wake adapter. Reserve it on first use.
export function externalMailbox(store: Store) {
  const caller = { agent: "chatgpt", id: randomUUID() };
  let initialized = false;
  return async (op: string, args: unknown) => {
    if (!initialized) {
      await store.pool.query(
        "INSERT INTO agents(id,label,harness) VALUES ('chatgpt','ChatGPT','external') ON CONFLICT DO NOTHING",
      );
      const { rows } = await store.pool.query("SELECT harness FROM agents WHERE id='chatgpt'");
      if (rows[0]?.harness !== "external") throw Error("The chatgpt mailbox address is already in use");
      initialized = true;
    }
    switch (op) {
      case "list_agents":
        return store.list();
      case "send_message":
        return store.send(caller, args);
      case "reply_message": {
        const { message_id, body, idempotency_key } = z.object({
          message_id: z.string().uuid(), body: z.string(), idempotency_key: z.string(),
        }).strict().parse(args);
        const { rows } = await store.pool.query(
          "SELECT sender FROM messages WHERE id=$1 AND recipient=$2", [message_id, caller.agent],
        );
        if (!rows.length) throw Error("Reply requires a message in your inbox");
        return store.send(caller, { recipient: rows[0].sender, reply_to: message_id, body, idempotency_key });
      }
      case "get_messages":
        return store.get(caller, page.parse(args));
      case "ack_messages":
        return store.ack(caller, args);
      default:
        throw Error("Unsupported external mailbox operation");
    }
  };
}
