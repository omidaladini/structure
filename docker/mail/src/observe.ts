import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  activity,
  harness,
  kinds,
  peekSchema,
  watchSchema,
  type Activity,
} from "./activity.js";
import { wakeRecipient } from "./developer.js";
import type { Store } from "./store.js";

export function parseRule(source: string) {
  const match = /^(?:(.*?)\s+)?every ([1-9]\d?)([mh])$/.exec(source);
  const seconds = match ? Number(match[2]) * (match[3] === "h" ? 3600 : 60) : 0;
  const terms = (match ? match[1] || "*" : source)
    .split("|")
    .map((s) => s.trim());
  const tests = terms.map((term) => {
    if (term === "*") return () => true;
    const parts = /^([a-z.]+)(?:\(([\w.-]{1,128})\))?$/.exec(term);
    if (
      !parts ||
      !kinds.safeParse(parts[1]).success ||
      (parts[2] && !parts[1].startsWith("tool."))
    )
      throw Error(
        "Expected an event, e.g. message | tool.failed(shell) | turn.finished every 2m",
      );
    return (event: Activity) =>
      parts[1] === event.kind && (!parts[2] || parts[2] === event.tool);
  });
  return {
    seconds,
    matches: (event: Activity) => tests.some((test) => test(event)),
  };
}

export class Observation {
  constructor(private store: Store) {}
  async init() {
    await this.store.pool.query(`
      CREATE TABLE IF NOT EXISTS observation (
        observer text REFERENCES agents(id), target text REFERENCES agents(id),
        peek boolean NOT NULL DEFAULT false, watch boolean NOT NULL DEFAULT false,
        rule text, pending text, due timestamptz, dropped bigint NOT NULL DEFAULT 0,
        PRIMARY KEY(observer,target), CHECK(observer<>target));
      INSERT INTO observation(observer,target)
        SELECT a.id,b.id FROM agents a CROSS JOIN agents b
        WHERE a.id IN ('claude','codex','opencode') AND b.id IN ('claude','codex','opencode')
          AND a.id<>b.id ON CONFLICT DO NOTHING;
      CREATE TABLE IF NOT EXISTS observation_log (
        observer text, target text, seq bigserial, at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
        event jsonb NOT NULL, PRIMARY KEY(observer,target,seq),
        FOREIGN KEY(observer,target) REFERENCES observation(observer,target));
    `);
  }
  async list(observer?: string) {
    return (
      await this.store.pool.query(
        `SELECT observer,target,peek,watch,rule,pending,due FROM observation
      WHERE ($1::text IS NULL OR observer=$1) ORDER BY observer,target`,
        [observer],
      )
    ).rows;
  }
  async toggle(input: unknown) {
    const { observer, target, permission } = z
      .object({
        observer: harness,
        target: harness,
        permission: z.enum(["peek", "watch"]),
      })
      .strict()
      .parse(input);
    return this.store.tx(async (c) => {
      const pair = [observer, target];
      const row = (
        await c.query(
          permission === "peek"
            ? "UPDATE observation SET peek=NOT peek,dropped=0 WHERE observer=$1 AND target=$2 RETURNING *"
            : "UPDATE observation SET watch=NOT watch,rule=NULL,pending=NULL,due=NULL WHERE observer=$1 AND target=$2 RETURNING *",
          pair,
        )
      ).rows[0];
      if (!row) throw Error("Choose another agent");
      if (!row.peek)
        await c.query(
          "DELETE FROM observation_log WHERE observer=$1 AND target=$2",
          pair,
        );
      return row;
    });
  }
  async peek(observer: string, input: unknown) {
    const {
      target,
      after,
      since,
      limit = 15,
    } = z.object(peekSchema).strict().parse(input);
    if (after && since) throw Error("Use either after or since");
    return this.store.tx(async (c) => {
      const grant = (
        await c.query(
          "SELECT * FROM observation WHERE observer=$1 AND target=$2 FOR SHARE",
          [observer, target],
        )
      ).rows[0];
      if (!grant?.peek)
        throw Error("Peek disabled for this pair in the Observe tab");
      const tail = !after && !since;
      const { rows } = await c.query(
        `SELECT seq,at,event FROM observation_log WHERE observer=$1 AND target=$2
        AND seq>$3 AND ($4::timestamptz IS NULL OR at >= $4) ORDER BY seq ${tail ? "DESC" : "ASC"} LIMIT $5`,
        [observer, target, after || "0", since, limit + 1],
      );
      const page = rows.slice(0, limit);
      if (tail) page.reverse();
      return {
        target,
        events: page.map((r) => ({ cursor: r.seq, at: r.at, ...r.event })),
        cursor: page.at(-1)?.seq || after || "0",
        has_more: !tail && rows.length > limit,
        truncated:
          BigInt(grant.dropped) > BigInt(after || 0) ||
          (tail && rows.length > limit),
      };
    });
  }
  async watch(observer: string, input: unknown) {
    const { action, target, rule } = z
      .object(watchSchema)
      .strict()
      .parse(input);
    if (action === "list") return this.list(observer);
    if (!target || (action === "set") !== !!rule)
      throw Error("Set requires target and rule. Remove requires target only.");
    const seconds = rule ? parseRule(rule).seconds : 0;
    return this.store.tx(async (c) => {
      // Serialize edits so simultaneous subscriptions cannot form a wake loop.
      await c.query("SELECT pg_advisory_xact_lock(809451)");
      const pair = [observer, target];
      const grant = (
        await c.query(
          "SELECT * FROM observation WHERE observer=$1 AND target=$2 FOR UPDATE",
          pair,
        )
      ).rows[0];
      if (!grant?.watch)
        throw Error("Watch disabled for this pair in the Observe tab");
      if (grant.rule === (rule || null)) return grant;
      if (
        rule &&
        (
          await c.query(
            `WITH RECURSIVE path(id) AS (
        SELECT $2::text UNION SELECT target FROM observation JOIN path ON observer=path.id WHERE rule IS NOT NULL)
        SELECT 1 FROM path WHERE id=$1`,
            pair,
          )
        ).rowCount
      )
        throw Error("Watch would create a wake loop");
      return (
        await c.query(
          `UPDATE observation SET rule=$3,pending=NULL,due=now()+$4*interval '1 second'
        WHERE observer=$1 AND target=$2 RETURNING *`,
          [...pair, rule, seconds],
        )
      ).rows[0];
    });
  }
  async record(target: string, input: unknown) {
    const event = activity.parse(input);
    await this.store.tx(async (c) => {
      const { rows } = await c.query(
        "SELECT * FROM observation WHERE target=$1 AND (peek OR rule IS NOT NULL) ORDER BY observer FOR UPDATE",
        [target],
      );
      for (const g of rows) {
        const pair = [g.observer, target];
        if (g.peek) {
          await c.query(
            "INSERT INTO observation_log(observer,target,event) VALUES($1,$2,$3)",
            [...pair, event],
          );
          await c.query(
            `WITH removed AS (
            DELETE FROM observation_log WHERE observer=$1 AND target=$2 AND seq<=(
              SELECT seq FROM observation_log WHERE observer=$1 AND target=$2 ORDER BY seq DESC OFFSET 500 LIMIT 1)
            RETURNING seq)
            UPDATE observation SET dropped=(SELECT max(seq) FROM removed)
            WHERE observer=$1 AND target=$2 AND EXISTS(SELECT FROM removed)`,
            pair,
          );
        }
        if (g.rule && parseRule(g.rule).matches(event))
          await c.query(
            "UPDATE observation SET pending=$3 WHERE observer=$1 AND target=$2",
            [...pair, event.kind],
          );
      }
    });
    return { ok: true };
  }
  async flush() {
    await this.store.tx(async (c) => {
      const { rows } =
        await c.query(`SELECT * FROM observation WHERE pending IS NOT NULL AND due<=now()
        ORDER BY observer,target FOR UPDATE SKIP LOCKED`);
      for (const g of rows) {
        const sender = "@watch-" + g.target;
        if (
          (
            await c.query(
              "SELECT 1 FROM messages WHERE sender=$1 AND recipient=$2 AND ack_at IS NULL",
              [sender, g.observer],
            )
          ).rowCount
        )
          continue;
        // Reserved, non-addressable sender. Never attribute a wake to the observed agent.
        await c.query(
          "INSERT INTO agents(id,label,harness) VALUES($1,'Watch','system') ON CONFLICT DO NOTHING",
          [sender],
        );
        const {
          rows: [agent],
        } = await c.query(
          "UPDATE agents SET next_seq=next_seq+1 WHERE id=$1 RETURNING next_seq",
          [g.observer],
        );
        const body =
          `Watch: ${g.target} matched ${g.rule}. Latest event: ${g.pending}. ` +
          "If Peek is enabled, review new activity after your last cursor. Send feedback only if useful. Acknowledge this notice.";
        await c.query(
          `INSERT INTO messages(id,sender,sender_run,recipient,body,seq,idempotency_key)
          VALUES($1,$2,$3,$4,$5,$6,$1::uuid::text)`,
          [
            randomUUID(),
            sender,
            randomUUID(),
            g.observer,
            body,
            agent.next_seq,
          ],
        );
        await wakeRecipient(c, g.observer, agent.next_seq);
        await c.query(
          `UPDATE observation SET pending=NULL,due=now()+$3*interval '1 second'
          WHERE observer=$1 AND target=$2`,
          [g.observer, g.target, parseRule(g.rule).seconds || 15],
        );
      }
    });
  }
}
