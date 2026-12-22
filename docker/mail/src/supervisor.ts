import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, writeFile, chmod, open, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { rpc, sleep } from "./common.js";
const dir = await mkdtemp(join(tmpdir(), "structure-mail-"));
await chmod(dir, 0o700);
const socket = join(dir, "mail.sock"),
  admin = randomBytes(32).toString("hex"),
  external = randomBytes(32).toString("hex"),
  monitor = randomBytes(32).toString("hex");
const cfg = join(dir, "daemon.json"),
  adminFile = join(dir, "launcher.json"),
  externalFile = join(dir, "external.json"),
  monitorFile = join(dir, "monitor.json");
let mailbox = {};
try { mailbox = JSON.parse(await readFile('/structure-staging/mailbox.json', 'utf8')); }
catch (error: any) { if (error.code !== 'ENOENT') throw error; }
await writeFile(cfg, JSON.stringify({ socket, admin, monitor, external, mailbox }), {
  mode: 0o600,
});
await writeFile(externalFile, JSON.stringify({ socket, token: external }), { mode: 0o600 });
await writeFile(adminFile, JSON.stringify({ socket, token: admin }), {
  mode: 0o600,
});
await writeFile(monitorFile, JSON.stringify({ socket, token: monitor }), {
  mode: 0o600,
});
const db = new pg.Client({
  host: "/run/postgresql",
  user: "dev",
  database: "postgres",
});
await db.connect();
if (
  !(await db.query("SELECT 1 FROM pg_database WHERE datname='structure_mail'"))
    .rowCount
)
  await db.query("CREATE DATABASE structure_mail");
await db.end();
const log = await open(join(dir, "service.log"), "a", 0o600);
let ending = false,
  daemon: ReturnType<typeof spawn>,
  child: ReturnType<typeof spawn>;
const start = () => {
  daemon = spawn(
    process.execPath,
    [join(dirname(fileURLToPath(import.meta.url)), "daemon.mjs"), cfg],
    { stdio: ["ignore", log.fd, log.fd] },
  );
  daemon.on("exit", () => {
    if (!ending) setTimeout(start, 1000);
  });
};
start();
let ready = false;
for (let i = 0; i < 100; i++) {
  try {
    await rpc({ socket, token: admin }, "health");
    ready = true;
    break;
  } catch {
    await sleep(100);
  }
}
if (!ready) {
  ending = true;
  daemon!.kill();
  throw new Error(`Mailbox service failed to start. See ${dir}/service.log`);
}
const env = {
  ...process.env,
  STRUCTURE_MAIL_EXTERNAL: externalFile,
  STRUCTURE_MAIL_ADMIN: adminFile,
  STRUCTURE_MAIL_MONITOR: monitorFile,
  STRUCTURE_MAIL_DIR: dir,
};
child = spawn(process.argv[2], process.argv.slice(3), {
  env,
  stdio: "inherit",
});
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    ending = true;
    // Keep the mailbox available while the owned runtime unregisters agents.
    // The normal child-exit path below then stops the daemon and PostgreSQL.
    child.kill(signal);
  });
process.on("SIGINT", () => {}); // Foreground child handles terminal Ctrl-C.
const code = await new Promise<number>((resolve) => {
  child.on("error", (e) => {
    console.error(e.message);
    resolve(1);
  });
  child.on("exit", (c, s) => resolve(c ?? (s === "SIGINT" ? 130 : 1)));
});
ending = true;
daemon!.kill("SIGTERM");
await Promise.race([new Promise((r) => daemon!.once("exit", r)), sleep(3000)]);
daemon!.kill("SIGKILL");
spawnSync(
  "pg_ctl",
  ["-D", "/var/lib/postgresql/data", "-m", "fast", "-w", "stop"],
  { stdio: "ignore", timeout: 10000 },
);
await log.close();
await rm(dir, { recursive: true, force: true });
process.exitCode = code;
