import { readFile } from "node:fs/promises";
import { context, rpc } from "./common.js";

// Only stdin carries user data. Never print runtime paths, credentials or stacks.
try {
  const runtime = JSON.parse(await readFile("/tmp/structure-runtime.json", "utf8"));
  const credentials = await context(runtime.env.STRUCTURE_MAIL_EXTERNAL);
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 65536) throw Error("Request too large");
  }
  const { op, args } = JSON.parse(input);
  const data = await rpc(credentials, op, args, 14000);
  process.stdout.write(JSON.stringify({ ok: true, data }));
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  const safe = /^(Unknown recipient|Idempotency key already used|Can only acknowledge|Reply requires|The chatgpt mailbox address|Message exceeds)/;
  process.stdout.write(JSON.stringify({ ok: false, error: safe.test(message) ? message : "External mailbox unavailable" }));
}
