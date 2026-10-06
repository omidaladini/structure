import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/opencode-plugin.js";

test("OpenCode appends notices to the owning busy session, preserves output, and defers dialogs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mail-opencode-"));
  const socket = join(directory, "mail.sock");
  let notices = 0, unavailable = false;
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const { op } = JSON.parse(raw);
    if (op === "tool_notice") {
      notices++;
      if (unavailable) { res.writeHead(400); res.end('{"error":"offline"}'); return; }
      res.end('{"text":"You have a message from Claude."}');
    } else res.end('{"ok":true}');
  });
  await new Promise<void>(r => server.listen(socket, r));
  const file = join(directory, "context.json");
  await writeFile(file, JSON.stringify({ socket, token: "test" }));
  const previous = process.env.STRUCTURE_MAIL_CONTEXT;
  process.env.STRUCTURE_MAIL_CONTEXT = file;
  const hooks = await plugin({ client: {} });
  const event = (type: string, properties: object) => hooks.event!({ event: { type, properties } });
  try {
    await event("session.created", { info: { id: "parent" } });
    await event("session.status", { sessionID: "parent", status: { type: "busy" } });
    const output = { output: "original result" };
    await hooks["tool.execute.after"]!({ sessionID: "child" }, output);
    assert.equal(notices, 0);
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, output);
    assert.equal(output.output, "original result\n\n[Structure mailbox notification]\nYou have a message from Claude.");
    await event("permission.asked", { sessionID: "parent" });
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, output);
    assert.equal(notices, 1);
    await event("permission.replied", { sessionID: "parent" });
    unavailable = true;
    const failed = { output: "tool failed with its own error" };
    await hooks["tool.execute.after"]!({ sessionID: "parent" }, failed);
    assert.equal(notices, 2);
    assert.equal(failed.output, "tool failed with its own error");
  } finally {
    await event("session.deleted", { info: { id: "parent" } });
    if (previous === undefined) delete process.env.STRUCTURE_MAIL_CONTEXT;
    else process.env.STRUCTURE_MAIL_CONTEXT = previous;
    await new Promise<void>(r => server.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("OpenCode cold start prepares one visible chat and delivers mail without a user prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mail-opencode-start-"));
  const socket = join(directory, "mail.sock");
  let wakes = 0, delivered = false, creates = 0, selected = "", ready = false;
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const { op, args } = JSON.parse(raw);
    if (op === "state" && args.state === "idle") ready = true;
    if (op === "wake") {
      assert(ready); assert.equal(selected, "startup");
      res.end(JSON.stringify(wakes++ === 0 ? {generation:1,text:"You have a message from Codex."} : null));
    } else res.end('{"ok":true}');
  });
  await new Promise<void>(r => server.listen(socket, r));
  const file = join(directory, "context.json");
  await writeFile(file, JSON.stringify({ socket, token: "test" }));
  const saved = {context:process.env.STRUCTURE_MAIL_CONTEXT, bootstrap:process.env.STRUCTURE_OPENCODE_BOOTSTRAP, model:process.env.STRUCTURE_OPENCODE_MODEL};
  process.env.STRUCTURE_MAIL_CONTEXT=file;process.env.STRUCTURE_OPENCODE_BOOTSTRAP="1";process.env.STRUCTURE_OPENCODE_MODEL="openrouter/moonshotai/kimi-k3";
  const hooks = await plugin({client:{
    session:{
      create:async({body}:any)=>{creates++;assert.deepEqual(body.model,{providerID:"openrouter",id:"moonshotai/kimi-k3"});return {data:{id:"startup"}}},
      promptAsync:async({path,body}:any)=>{assert.equal(path.id,"startup");assert.equal(body.parts[0].text,"You have a message from Codex.");delivered=true;return {}},
    },
    tui:{publish:async({body}:any)=>{assert.equal(body.type,"tui.session.select");selected=body.properties.sessionID;return {data:true}}},
  }});
  try {
    for(let i=0;i<40&&!delivered;i++)await new Promise(r=>setTimeout(r,50));
    assert(delivered,"No startup wake without a user prompt");
    await new Promise(r=>setTimeout(r,1100));assert.equal(creates,1);
  } finally {
    await hooks.event!({event:{type:"session.deleted",properties:{info:{id:"startup"}}}});
    for(const [key,value] of Object.entries({STRUCTURE_MAIL_CONTEXT:saved.context,STRUCTURE_OPENCODE_BOOTSTRAP:saved.bootstrap,STRUCTURE_OPENCODE_MODEL:saved.model}))value===undefined?delete process.env[key]:process.env[key]=value;
    await new Promise<void>(r=>server.close(()=>r()));await rm(directory,{recursive:true,force:true});
  }
});
