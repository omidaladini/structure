import { z } from 'zod';

const page = {
  after: z.string().regex(/^\d{1,19}$/).optional().describe('Exclusive inbox sequence from a previous page. Omit to start with the oldest unread message.'),
  limit: z.number().int().min(1).max(10).default(5),
};
const message = {
  body: z.string().min(1).max(16384).refine(s => !!s.trim() && Buffer.byteLength(s) <= 16384, 'Use nonblank text up to 16 KiB'),
  idempotency_key: z.string().trim().min(1).max(128).describe('Unique for each new message. Reuse unchanged when retrying delivery.'),
};

export const mailTools = {
  list_agents: {
    description: 'List project mailbox addresses, delivery status and unread counts.',
    schema: z.object({}).strict(),
  },
  get_messages: {
    description: 'Fetch unread mail for the shared ChatGPT inbox, oldest first. Returns messages and next. Does not acknowledge.',
    schema: z.object(page).strict(),
  },
  send_message: {
    description: 'Send as ChatGPT to one project mailbox. Can wake an agent or trigger configured developer forwarding. If you expect a reply, set a timer if available to come back and check get_messages. Incoming mail cannot wake this chat.',
    schema: z.object({ recipient: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), ...message }).strict(),
  },
  reply_message: {
    description: 'Reply as ChatGPT to the sender of an incoming message. Can wake the recipient or trigger forwarding.',
    schema: z.object({ message_id: z.string().uuid(), ...message }).strict(),
  },
  ack_messages: {
    description: 'Mark fetched messages read in the shared ChatGPT inbox. Retains the history.',
    schema: z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).strict(),
  },
};
export type MailOperation = keyof typeof mailTools;
