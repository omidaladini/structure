import { randomUUID } from "node:crypto";
import { z } from "zod";
import type pg from "pg";
import type { Store } from "./store.js";

export const mailboxConfig = z.object({
  developer_name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f-\x9f]+$/).default("Developer"),
  telegram: z.object({
    bot_token: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/),
    chat_id: z.string().regex(/^(?:-?\d+|@[A-Za-z0-9_]+)$/),
  }).optional(),
});
export type MailboxConfig = z.input<typeof mailboxConfig>;
export type DeveloperSettings = {
  id: string; label: string; mode: "keep" | "agent" | "telegram";
  target: string | null; telegram_ready: boolean; telegram_chat: string | null;
  pending: number; delivery_error: string | null;
};
export const routeSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("keep") }).strict(),
  z.object({ mode: z.literal("agent"), target: z.string().min(1).max(40) }).strict(),
  z.object({ mode: z.literal("telegram") }).strict(),
]);

export async function initDeveloper(store: Store) {
  await store.pool.query(`
    CREATE TABLE IF NOT EXISTS developer_mailbox (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
      agent text NOT NULL REFERENCES agents(id),
      mode text NOT NULL DEFAULT 'keep' CHECK(mode IN ('keep','agent','telegram')),
      target text REFERENCES agents(id), telegram_chat text);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS forwarded_from uuid REFERENCES messages(id);
    CREATE UNIQUE INDEX IF NOT EXISTS messages_forwarded ON messages(forwarded_from) WHERE forwarded_from IS NOT NULL;
    CREATE TABLE IF NOT EXISTS telegram_outbox (
      message uuid PRIMARY KEY REFERENCES messages(id), chat_id text NOT NULL,
      next_part int NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0,
      due timestamptz NOT NULL DEFAULT now(), claimed_until timestamptz,
      claim uuid, error text, done boolean NOT NULL DEFAULT false);
  `);
  await store.tx(async c => {
    // Keep the original mailbox address when its display name changes, so old
    // conversation references and queued deliveries stay valid.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('structure-developer-init',0))");
    const existing = (await c.query("SELECT agent FROM developer_mailbox")).rows[0];
    if (existing) {
      await c.query("UPDATE agents SET label=$2 WHERE id=$1", [existing.agent, store.config.developer_name]);
      return;
    }
    let id = store.config.developer_name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    if (!id || id === 'chatgpt') id = 'developer';
    if (!/^[a-z]/.test(id)) id = ('dev-' + id).slice(0, 40);
    if ((await c.query("SELECT 1 FROM agents WHERE id=$1", [id])).rowCount) id = 'dev-' + randomUUID().slice(0, 8);
    await c.query("INSERT INTO agents(id,label,harness) VALUES($1,$2,'developer')", [id, store.config.developer_name]);
    await c.query("INSERT INTO developer_mailbox(agent) VALUES($1)", [id]);
  });
}

export async function developerSettings(store: Store): Promise<DeveloperSettings> {
  const row = (await store.pool.query(`SELECT a.id,a.label,d.mode,d.target,
    (SELECT count(*)::int FROM telegram_outbox WHERE NOT done) AS pending,
    (SELECT error FROM telegram_outbox WHERE NOT done AND error IS NOT NULL ORDER BY due LIMIT 1) AS delivery_error
    FROM developer_mailbox d JOIN agents a ON a.id=d.agent`)).rows[0];
  return { ...row, telegram_ready: !!store.config.telegram, telegram_chat: store.config.telegram?.chat_id ?? null };
}

export async function configureDeveloper(store: Store, input: unknown) {
  const route = routeSchema.parse(input);
  if (route.mode === 'telegram' && !store.config.telegram)
    throw new Error('Set telegram.bot_token and telegram.chat_id in ~/.structure/secrets.yaml before enabling Telegram');
  await store.tx(async c => {
    await c.query('SELECT agent FROM developer_mailbox FOR UPDATE');
    if (route.mode === 'agent' && !(await c.query(
      "SELECT 1 FROM agents WHERE id=$1 AND harness<>'developer'", [route.target],
    )).rowCount) throw new Error('Choose an existing agent mailbox');
    await c.query('UPDATE developer_mailbox SET mode=$1,target=$2,telegram_chat=$3', [route.mode, route.mode === 'agent' ? route.target : null, route.mode === 'telegram' ? store.config.telegram!.chat_id : null]);
  });
  return developerSettings(store);
}

export async function wakeRecipient(c: pg.PoolClient, recipient: string, seq: string) {
  await c.query(`INSERT INTO wake_state(agent,generation,due) VALUES($1,$2,now()+interval '400 milliseconds')
    ON CONFLICT(agent) DO UPDATE SET generation=$2,attempts=0,due=now()+interval '400 milliseconds'`, [recipient, seq]);
  await c.query("SELECT pg_notify('structure_mail',$1)", [recipient]);
}

// Called inside send's transaction. The original is always retained in the
// developer inbox; agent forwarding and its acknowledgement commit together.
export async function routeDeveloper(c: pg.PoolClient, route: { agent: string; mode: string; target: string; telegram_chat: string }, message: { id: string; body: string }) {
  if (route.mode === 'telegram') {
    await c.query('INSERT INTO telegram_outbox(message,chat_id) VALUES($1,$2)', [message.id, route.telegram_chat]);
    return 'queued';
  }
  if (route.mode === 'agent') {
    const target = (await c.query('UPDATE agents SET next_seq=next_seq+1 WHERE id=$1 RETURNING next_seq,harness', [route.target])).rows[0];
    await c.query(`INSERT INTO messages(id,sender,sender_run,recipient,body,seq,reply_to,idempotency_key,forwarded_from)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$7)`,
      [randomUUID(), route.agent, randomUUID(), route.target, message.body,
        target.next_seq, message.id, 'structure-forward:' + message.id]);
    if (target.harness !== 'external') await wakeRecipient(c, route.target, target.next_seq);
  }
  await c.query('UPDATE messages SET ack_at=now() WHERE id=$1', [message.id]);
  return route.mode === 'keep' ? 'acknowledged' : 'forwarded';
}

export async function retryTelegram(store: Store) {
  await store.pool.query(`UPDATE telegram_outbox SET attempts=0,due=now(),error=NULL
    WHERE NOT done AND (claimed_until IS NULL OR claimed_until<now())`);
  return { ok: true };
}
