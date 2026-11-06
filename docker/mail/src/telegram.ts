import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';

// Plain text only: never interpret message content as Telegram markup. Split
// by UTF-16 length without splitting surrogate pairs, below sendMessage's limit.
export function telegramParts(text: string): string[] {
  const parts: string[] = [];
  let part = '';
  for (const character of text) {
    if (part.length + character.length > 4000) { parts.push(part); part = ''; }
    part += character;
  }
  if (part) parts.push(part);
  return parts;
}

export async function deliverTelegram(store: Store, request: typeof fetch = fetch) {
  const claim = randomUUID();
  const row = await store.tx(async c => {
    // One external request per tick. A durable claim fences concurrent workers;
    // a crashed worker's claim expires, without losing the retained message.
    const next = (await c.query(`SELECT o.*,m.body,m.sender,m.recipient
      FROM telegram_outbox o JOIN messages m ON m.id=o.message
      WHERE NOT o.done AND o.attempts<3 AND o.due<=now()
      AND (o.claimed_until IS NULL OR o.claimed_until<now())
      ORDER BY m.ordinal FOR UPDATE OF o SKIP LOCKED LIMIT 1`)).rows[0];
    if (!next) return null;
    await c.query("UPDATE telegram_outbox SET claim=$2,claimed_until=now()+interval '30 seconds' WHERE message=$1", [next.message, claim]);
    return next;
  });
  if (!row) return;
  const workspace = process.env.STRUCTURE_MAIL_APP || 'Structure';
  const parts = telegramParts(`${workspace}: ${row.sender} -> ${row.recipient}\n\n${row.body}`);
  let retryAfter = 5;
  try {
    if (!store.config.telegram) throw new Error('Telegram is not configured; mail retained');
    const response = await request(`https://api.telegram.org/bot${store.config.telegram.bot_token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: row.chat_id, text: parts[row.next_part], link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json() as any;
    if (!response.ok || result.ok !== true) {
      const seconds = Number(result.parameters?.retry_after);
      if (Number.isFinite(seconds) && seconds > 0) retryAfter = Math.min(86400, Math.ceil(seconds));
      // Never expose API URLs, tokens, or arbitrary remote response text.
      throw new Error(`Telegram rejected delivery (HTTP ${response.status}); check bot access and chat ID`);
    }
    const done = row.next_part + 1 === parts.length;
    await store.tx(async c => {
      const updated = await c.query(`UPDATE telegram_outbox SET next_part=next_part+1,done=$3,
        attempts=0,error=NULL,claim=NULL,claimed_until=NULL,due=now()+interval '1 second'
        WHERE message=$1 AND claim=$2`, [row.message, claim, done]);
      if (updated.rowCount && done) await c.query('UPDATE messages SET ack_at=now() WHERE id=$1', [row.message]);
    });
  } catch (error) {
    const safe = error instanceof Error && (error.message.startsWith('Telegram rejected') || error.message.startsWith('Telegram is not configured'))
      ? error.message : 'Telegram request failed or timed out; mail retained';
    await store.pool.query(`UPDATE telegram_outbox SET attempts=attempts+1,error=$3,
      claim=NULL,claimed_until=NULL,due=now()+($4 * interval '1 second')
      WHERE message=$1 AND claim=$2`, [row.message, claim, safe, retryAfter]);
  }
}
