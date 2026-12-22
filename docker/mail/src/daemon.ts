import { Observation } from "./observe.js";
import http from "node:http";
import { chmod, readFile, rm } from "node:fs/promises";
import pg from "pg";
import { dirname } from "node:path";
import { flushLifecycle } from "./lifecycle.js";
import { externalMailbox } from "./external-mail.js";
import { Store } from "./store.js";
import { configureDeveloper, developerSettings, retryTelegram, type MailboxConfig } from "./developer.js";
import { deliverTelegram } from "./telegram.js";
import { senderNotice, errorText } from "./common.js";
export async function serve(
  socket: string,
  admin: string,
  monitor: string,
  pool: pg.Pool,
  config: MailboxConfig = {},
  external?: string,
) {
  const store = new Store(pool, config);
  await store.init();
  const observation = new Observation(store);
  await observation.init();
  const collaborate = externalMailbox(store);
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/rpc")
        throw new Error("Unknown endpoint");
      req.setEncoding("utf8");
      let text = "";
      for await (const chunk of req) {
        text += chunk;
        if (Buffer.byteLength(text) > 65536)
          throw new Error("Request too large");
      }
      const { op, args = {} } = JSON.parse(text);
      const token = (req.headers.authorization || "").replace(/^Bearer /, "");
      let result: unknown;
      if (token === admin) {
        if (op === "register") result = await store.register(args);
        else if (op === "health") result = { ok: true };
        else throw new Error("Unknown launcher operation");
      } else if (external && token === external) {
        result = await collaborate(op, args);
      } else if (token === monitor) {
        if (op === "observation_panel") result = await observation.list();
        else if (op === "observation_toggle") result = await observation.toggle(args);
        else if (op === "history") result = await store.history(args);
        else if (op === "list_agents") result = await store.list();
        else if (op === "developer_settings") result = await developerSettings(store);
        else if (op === "configure_developer") result = await configureDeveloper(store, args);
        else if (op === "retry_developer_mail") result = await retryTelegram(store);
        else throw new Error("Monitor is read-only except for developer and observation settings");
      } else {
        const caller = await store.caller(
          token,
          op === "register_agent" || op === "heartbeat",
        );
        switch (op) {
          case "activity":
            result = await observation.record(caller.agent, args);
            break;
          case "peek":
            result = await observation.peek(caller.agent, args);
            break;
          case "watch":
            result = await observation.watch(caller.agent, args);
            break;
          case "register_agent":
            result = await store.reconnect(caller.id);
            break;
          case "heartbeat":
            result = await store.heartbeat(caller.id, args);
            break;
          case "unregister_agent":
            result = await store.state(caller.id, { state: "offline" });
            break;
          case "state":
            result = await store.state(caller.id, args);
            break;
          case "list_agents":
            result = await store.list();
            break;
          case "send_message":
            result = await store.send(caller, args);
            break;
          case "get_messages":
            result = await store.get(caller, args);
            break;
          case "ack_messages":
            result = await store.ack(caller, args);
            break;
          case "wake_ready":
            // A native adapter has restored its watch/target after a lifecycle change.
            await pool.query("UPDATE wake_state SET attempts=0,due=now() WHERE agent=$1 AND run=$2", [caller.agent, caller.id]);
            await pool.query("UPDATE agent_runs SET error=NULL WHERE id=$1", [caller.id]);
            result = { ok: true };
            break;
          case "tool_notice":
          case "wake":
            result = await store.tx(async (c) => {
              const boundary = op === "tool_notice";
              const w = (
                await c.query(
                  `SELECT w.* FROM wake_state w JOIN agents a ON a.id=w.agent WHERE a.active_run=$1 AND (w.due<=now() OR ($2 AND w.generation>w.notified)) AND (w.claimed_until IS NULL OR w.claimed_until<now()) AND w.attempts<3 FOR UPDATE OF w`,
                  [caller.id, boundary],
                )
              ).rows[0];
              if (!w || !(boundary ? ["busy", "idle"] : ["idle"]).includes(caller.state)) return null;
              const rows = (
                await c.query(
                  `SELECT DISTINCT a.label FROM messages m JOIN agents a ON a.id=m.sender WHERE m.recipient=$1 AND m.ack_at IS NULL ORDER BY a.label`,
                  [caller.agent],
                )
              ).rows;
              if (!rows.length) return null;
              if (boundary) {
                // Reserve the inline notice atomically. Parallel completions and
                // idle wakes share one budget. If the hook dies after this commit,
                // unacknowledged mail remains eligible for a bounded retry.
                await c.query(
                  "UPDATE wake_state SET notified=generation,attempts=attempts+1,due=now()+interval '60 seconds',run=$2 WHERE agent=$1",
                  [caller.agent, caller.id],
                );
              } else await c.query(
                "UPDATE wake_state SET claimed_until=now()+interval '30 seconds',run=$2 WHERE agent=$1",
                [caller.agent, caller.id],
              );
              return {
                generation: w.generation,
                text: senderNotice(rows.map((r) => r.label)),
                target: caller.target,
              };
            });
            break;
          case "wake_result": {
            if (!/^\d+$/.test(String(args.generation)))
              throw new Error("Invalid wake generation");
            await pool.query(
              `UPDATE wake_state SET notified=$3,claimed_until=NULL,attempts=CASE WHEN generation=$3 THEN attempts+1 ELSE 0 END,due=CASE WHEN generation=$3 THEN now()+interval '60 seconds' ELSE now()+interval '400 milliseconds' END WHERE agent=$1 AND run=$2`,
              [caller.agent, caller.id, args.generation],
            );
            await pool.query("UPDATE agent_runs SET error=$2 WHERE id=$1", [
              caller.id,
              args.error ? String(args.error).slice(0, 200) : null,
            ]);
            result = { ok: true };
            break;
          }
          default:
            throw new Error("Unknown mailbox operation");
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: errorText(error) }));
    }
  });
  await rm(socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  await chmod(socket, 0o600);
  let watching = false;
  const watchTimer = setInterval(async () => {
    if (watching) return;
    watching = true;
    try { await observation.flush(); }
    catch (error) { console.error("Watch delivery failed", errorText(error)); }
    finally { watching = false; }
  }, 1000);
  watchTimer.unref();
  let flushing = false;
  const lifecycleTimer = setInterval(async () => {
    if (flushing) return;
    flushing = true;
    try { await flushLifecycle(dirname(socket), store); }
    catch { /* Retry on the next tick; the durable reports remain on disk. */ }
    finally { flushing = false; }
  }, 1000);
  lifecycleTimer.unref();
  let delivering = false;
  const deliveryTimer = setInterval(async () => {
    if (delivering) return;
    delivering = true;
    try { await deliverTelegram(store); }
    catch { /* Durable claims and queued messages survive failures. */ }
    finally { delivering = false; }
  }, 1000);
  deliveryTimer.unref();
  server.once("close", () => { clearInterval(watchTimer); clearInterval(lifecycleTimer); clearInterval(deliveryTimer); });
  return { server, store };
}
if (process.argv[1]?.endsWith("/daemon.mjs")) {
  const cfg = JSON.parse(await readFile(process.argv[2], "utf8"));
  const pool = new pg.Pool({
    host: "/run/postgresql",
    user: "dev",
    database: "structure_mail",
    max: 8,
  });
  pool.on("error", (error) =>
    console.error("Mailbox database connection:", error.message),
  );
  const { server } = await serve(cfg.socket, cfg.admin, cfg.monitor, pool, cfg.mailbox, cfg.external);
  const stop = () => {
    server.close(() => {
      void pool.end().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
