import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { context, rpc, instructions, errorText } from "./common.js";
const ctx = await context(process.argv[2]);
const server = new McpServer(
  { name: "structure_mail", version: "0.1.0" },
  { instructions: `Your mailbox is ${ctx.agent}. ${instructions}` },
);
const schemas = {
  register_agent: {},
  unregister_agent: {},
  list_agents: {},
  send_message: {
    recipient: z.string(),
    body: z.string().max(16384),
    reply_to: z.string().uuid().optional(),
    idempotency_key: z.string().min(1).max(128),
  },
  get_messages: {
    after: z.string().optional(),
    limit: z.number().int().min(1).max(20).optional(),
  },
  ack_messages: { ids: z.array(z.string().uuid()).min(1).max(100) },
};
const descriptions: Record<string, string> = {
  register_agent:
    "Reconnect your assigned mailbox. The launcher registers it automatically.",
  unregister_agent: "Mark your mailbox offline, retaining pending mail.",
  list_agents: "List workspace recipients, availability, and pending counts.",
  send_message:
    "Persist a message for a workspace agent or the developer mailbox. Use reply_to when replying and reuse idempotency_key only for retries.",
  get_messages:
    "Read your unacknowledged messages, oldest first. Notifications contain only sender names; retrieve the actual messages here.",
  ack_messages:
    "Confirm receipt of fetched message IDs. This does not mean their requested work is finished.",
};
for (const [name, inputSchema] of Object.entries(schemas))
  server.registerTool(
    name,
    {
      description: descriptions[name],
      inputSchema,
      _meta: { "anthropic/alwaysLoad": true },
      annotations: {
        readOnlyHint: name === "list_agents",
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args: any) => {
      try {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(await rpc(ctx, name, args)),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: errorText(error) }],
        };
      }
    },
  );
await server.connect(new StdioServerTransport());
