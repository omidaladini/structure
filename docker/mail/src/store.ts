import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { mailboxConfig, initDeveloper, developerSettings, routeDeveloper, wakeRecipient, type MailboxConfig } from "./developer.js";
export const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const uuid = z.string().uuid();
export class Store {
  config: z.output<typeof mailboxConfig>;
  constructor(public pool: pg.Pool, config: MailboxConfig = {}) { this.config = mailboxConfig.parse(config); }
  async init() {
    await this.pool.query(`
 CREATE TABLE IF NOT EXISTS agents (id text PRIMARY KEY, label text NOT NULL, harness text NOT NULL, next_seq bigint NOT NULL DEFAULT 0, active_run uuid);
 CREATE TABLE IF NOT EXISTS agent_runs (id uuid PRIMARY KEY, agent text NOT NULL REFERENCES agents(id), token_hash text NOT NULL UNIQUE, lease_until timestamptz NOT NULL, state text NOT NULL DEFAULT 'starting', target jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), error text);
 CREATE TABLE IF NOT EXISTS messages (ordinal bigserial UNIQUE, id uuid PRIMARY KEY, sender text NOT NULL REFERENCES agents(id), sender_run uuid NOT NULL, recipient text NOT NULL REFERENCES agents(id), body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), seq bigint NOT NULL, reply_to uuid REFERENCES messages(id), idempotency_key text NOT NULL, fetched_at timestamptz, ack_at timestamptz, UNIQUE(sender,idempotency_key), UNIQUE(recipient,seq));
 CREATE INDEX IF NOT EXISTS messages_pending ON messages(recipient,seq) WHERE ack_at IS NULL;
 CREATE TABLE IF NOT EXISTS wake_state (agent text PRIMARY KEY REFERENCES agents(id), generation bigint NOT NULL DEFAULT 0, notified bigint NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0, due timestamptz NOT NULL DEFAULT now(), claimed_until timestamptz, run uuid);
 INSERT INTO agents(id,label,harness) VALUES ('claude','Claude','claude'),('codex','Codex','codex'),('opencode','OpenCode','opencode') ON CONFLICT DO NOTHING;
 `);
    await initDeveloper(this);
  }
  async tx<T>(fn: (client: pg.PoolClient) => Promise<T>) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const value = await fn(c);
      await c.query("COMMIT");
      return value;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async register(input: unknown) {
    const a = z
      .object({
        agent: name,
        harness: z.enum(["claude", "codex", "opencode"]),
        token: z.string().min(32),
        target: z.record(z.string(), z.unknown()).default({}),
      })
      .parse(input);
    return this.tx(async (c) => {
      await c.query(
        "INSERT INTO agents(id,label,harness) VALUES($1,$1,$2) ON CONFLICT DO NOTHING",
        [a.agent, a.harness],
      );
      const row = (
        await c.query("SELECT * FROM agents WHERE id=$1 FOR UPDATE", [a.agent])
      ).rows[0];
      if (row.harness === "external") throw new Error("External mailbox cannot register an agent");
      if (row.harness === "developer") throw new Error("Developer mailbox cannot register an agent");
      const live = await c.query(
        "SELECT id FROM agent_runs WHERE id=$1 AND lease_until>now() AND state<>'offline'",
        [row.active_run],
      );
      if (live.rowCount) throw new Error("Mailbox already has a live owner");
      const id = randomUUID();
      await c.query(
        "INSERT INTO agent_runs(id,agent,token_hash,lease_until,target) VALUES($1,$2,$3,now()+interval '30 seconds',$4)",
        [id, a.agent, hash(a.token), JSON.stringify(a.target)],
      );
      await c.query("UPDATE agents SET active_run=$2 WHERE id=$1", [
        a.agent,
        id,
      ]);
      await c.query(
        `INSERT INTO wake_state(agent,generation,run) SELECT $1,next_seq,$2 FROM agents WHERE id=$1 ON CONFLICT(agent) DO UPDATE SET notified=0,attempts=0,due=now(),claimed_until=NULL,run=$2`,
        [a.agent, id],
      );
      return { agent: a.agent, run: id };
    });
  }
  async caller(token: string, reconnect = false) {
    const row = (
      await this.pool.query(
        `SELECT r.* FROM agent_runs r JOIN agents a ON a.active_run=r.id WHERE r.token_hash=$1 AND ($2 OR (r.lease_until>now() AND r.state<>'offline'))`,
        [hash(token), reconnect],
      )
    ).rows[0];
    if (!row) throw new Error("Mailbox session expired");
    return row;
  }
  async reconnect(run: string) {
    await this.pool.query(
      "UPDATE agent_runs SET lease_until=now()+interval '30 seconds',state=CASE WHEN state='offline' THEN CASE WHEN target ? 'session' THEN 'idle' ELSE 'starting' END ELSE state END WHERE id=$1",
      [run],
    );
    return { ok: true };
  }
  async heartbeat(run: string, input: unknown = {}) {
    const a = z.object({ delivery_error: z.string().max(200).nullable().optional() }).parse(input);
    await this.pool.query(
      "UPDATE agent_runs SET lease_until=now()+interval '30 seconds',error=CASE WHEN $2 THEN $3 ELSE error END WHERE id=$1",
      [run, a.delivery_error !== undefined, a.delivery_error ?? null],
    );
    return { ok: true };
  }
  async state(run: string, input: unknown) {
    const a = z
      .object({
        state: z
          .enum(["starting", "idle", "busy", "waiting", "offline"])
          .optional(),
        target: z.record(z.string(), z.unknown()).optional(),
      })
      .extend({ order: z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z-[0-9a-f-]{36}$/).optional() })
      .parse(input);
    const target = { ...a.target, ...(a.order ? { lifecycle_order: a.order } : {}) };
    await this.pool.query(
      "UPDATE agent_runs SET state=COALESCE($2,state),target=target || $3::jsonb,error=NULL WHERE id=$1 AND ($4::text IS NULL OR target->>'lifecycle_order' IS NULL OR target->>'lifecycle_order'<=$4)",
      [run, a.state, JSON.stringify(target), a.order],
    );
    return { ok: true };
  }
  async list() {
    const developer = await developerSettings(this);
    return (
      await this.pool.query(
        `SELECT a.id,a.label,a.harness,CASE WHEN a.harness='external' THEN 'on-demand' WHEN r.lease_until>now() THEN r.state ELSE 'offline' END AS status,CASE WHEN w.attempts>=3 AND EXISTS(SELECT 1 FROM messages m WHERE m.recipient=a.id AND m.ack_at IS NULL) THEN COALESCE(r.error,'Wake retry limit reached; mail retained') ELSE r.error END AS delivery_error,CASE WHEN r.lease_until>now() THEN r.target->>'adapter' END AS wake_adapter,(SELECT count(*)::int FROM messages m WHERE m.recipient=a.id AND m.ack_at IS NULL) AS pending FROM agents a LEFT JOIN agent_runs r ON a.active_run=r.id LEFT JOIN wake_state w ON w.agent=a.id WHERE a.harness<>'system' ORDER BY a.id`,
      )
    ).rows.map(a => a.id === developer.id ? {
      ...a, status: developer.mode === 'keep' ? 'auto-ack' : 'forwarding',
      routing: developer.mode, forwarding_to: developer.target,
      delivery_error: developer.delivery_error,
    } : a);
  }
  async send(caller: any, input: unknown) {
    const a = z
      .object({
        recipient: name,
        body: z.string().min(1).max(16384),
        reply_to: uuid.optional(),
        idempotency_key: z.string().min(1).max(128),
      })
      .strict()
      .parse(input);
    if (Buffer.byteLength(a.body) > 16384)
      throw new Error("Message exceeds 16 KiB");
    return this.tx(async (c) => {
      // Serializes retries without locking two mailboxes in opposite orders.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify([caller.agent, a.idempotency_key]),
      ]);
      const prior = (
        await c.query(
          "SELECT * FROM messages WHERE sender=$1 AND idempotency_key=$2",
          [caller.agent, a.idempotency_key],
        )
      ).rows[0];
      if (prior) {
        if (
          prior.recipient !== a.recipient ||
          prior.body !== a.body ||
          prior.reply_to !== (a.reply_to || null)
        )
          throw new Error(
            "Idempotency key already used for a different message",
          );
        return { id: prior.id, status: prior.ack_at ? "acknowledged" : "queued", duplicate: true };
      }
      const route = (await c.query("SELECT * FROM developer_mailbox WHERE agent=$1 FOR SHARE", [a.recipient])).rows[0];
      const target = (
        await c.query(
          "UPDATE agents SET next_seq=next_seq+1 WHERE id=$1 RETURNING next_seq,harness",
          [a.recipient],
        )
      ).rows[0];
      if (!target) throw new Error("Unknown recipient");
      if (
        a.reply_to &&
        !(
          await c.query(
            "SELECT id FROM messages WHERE id=$1 AND (recipient=$2 OR sender=$2)",
            [a.reply_to, caller.agent],
          )
        ).rowCount
      )
        throw new Error("Reply message is not in your conversation");
      const id = randomUUID();
      await c.query(
        "INSERT INTO messages(id,sender,sender_run,recipient,body,seq,reply_to,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          id,
          caller.agent,
          caller.id,
          a.recipient,
          a.body,
          target.next_seq,
          a.reply_to,
          a.idempotency_key,
        ],
      );
      let status = "queued";
      if (route) status = await routeDeveloper(c, route, {
        id, body: a.body,
      });
      else if (target.harness !== "external") await wakeRecipient(c, a.recipient, target.next_seq);
      return { id, status, duplicate: false };
    });
  }
  async get(caller: any, input: unknown) {
    const a = z
      .object({
        after: z.string().regex(/^\d+$/).default("0"),
        limit: z.number().int().min(1).max(20).default(20),
      })
      .parse(input);
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          "SELECT id,sender,recipient,body,seq,created_at,reply_to,forwarded_from FROM messages WHERE recipient=$1 AND ack_at IS NULL AND seq>$2 ORDER BY seq LIMIT $3",
          [caller.agent, a.after, a.limit],
        )
      ).rows;
      if (rows.length)
        await c.query(
          "UPDATE messages SET fetched_at=COALESCE(fetched_at,now()) WHERE id=ANY($1::uuid[])",
          [rows.map((r) => r.id)],
        );
      return { messages: rows, next: rows.at(-1)?.seq || a.after };
    });
  }
  async ack(caller: any, input: unknown) {
    const a = z.object({ ids: z.array(uuid).min(1).max(100) }).parse(input);
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          "SELECT id,recipient,fetched_at FROM messages WHERE id=ANY($1::uuid[])",
          [a.ids],
        )
      ).rows;
      if (
        rows.length !== new Set(a.ids).size ||
        rows.some((r) => r.recipient !== caller.agent || !r.fetched_at)
      )
        throw new Error(
          "Can only acknowledge messages fetched from your inbox",
        );
      await c.query(
        "UPDATE messages SET ack_at=COALESCE(ack_at,now()) WHERE id=ANY($1::uuid[])",
        [a.ids],
      );
      return { acknowledged: [...new Set(a.ids)] };
    });
  }
  async history(input: unknown) {
    const a = z
      .object({
        before: z.string().regex(/^\d+$/).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      })
      .parse(input);
    return (
      await this.pool.query(
        "SELECT ordinal,id,sender,recipient,body,created_at,reply_to,ack_at,forwarded_from FROM messages WHERE ($1::bigint IS NULL OR ordinal<$1) ORDER BY ordinal DESC LIMIT $2",
        [a.before, a.limit],
      )
    ).rows;
  }
}
