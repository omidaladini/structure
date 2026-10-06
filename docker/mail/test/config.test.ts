import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../src/config.js";

test("Claude explicit settings retain user hooks and permissions alongside mailbox settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mail-config-"));
  try {
    const userHook = { hooks: [{ type: "command", command: "user-hook" }] };
    const result = await configure("claude", ["claude", "--settings", JSON.stringify({
      model: "custom", hooks: { Stop: [userHook] }, permissions: { allow: ["Read"], deny: ["Bash"] },
    }), "--resume"], join(dir, "context.json"), {});
    assert.equal(result.argv.filter(a => a === "--settings").length, 1);
    const settings = JSON.parse(await readFile(result.argv[result.argv.indexOf("--settings") + 1], "utf8"));
    assert.equal(settings.model, "custom");
    assert.deepEqual(settings.hooks.Stop[0], userHook);
    assert.equal(settings.hooks.Stop.length, 2);
    assert.equal(settings.hooks.CwdChanged.length, 1);
    assert.equal(settings.hooks.PostToolUse.length, 1);
    assert.equal(settings.hooks.PostToolUseFailure.length, 1);
    assert.deepEqual(settings.permissions.deny, ["Bash"]);
    assert.deepEqual(settings.permissions.allow, ["Read", "mcp__structure_mail__*"]);
    assert(result.argv.includes("--resume"));
    const mcp = JSON.parse(await readFile(result.argv[result.argv.indexOf("--mcp-config") + 1], "utf8"));
    assert.equal(mcp.mcpServers.structure_mail.alwaysLoad, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("OpenCode keeps existing providers, plugins, and MCP servers; Codex keeps its private home", async () => {
  const existing = { provider: { custom: {} }, plugin: ["user-plugin"], mcp: { existing: {} }, permission: { edit: "ask" } };
  const result = await configure("opencode", ["opencode"], "/tmp/context.json", { OPENCODE_CONFIG_CONTENT: JSON.stringify(existing) });
  const config = JSON.parse(result.env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(config.provider, existing.provider);
  assert.deepEqual(config.mcp.existing, {});
  assert.equal(config.plugin[0], "user-plugin");
  assert.equal(config.permission.edit, "ask");
  assert.equal(config.permission["structure_mail_*"], "allow");
  const env = { CODEX_HOME: "/private/app/codex" };
  const codex = await configure("codex", ["codex", "--resume"], "/tmp/context.json", env);
  assert.equal(codex.env, env);
  assert(codex.argv.includes("--resume"));
  assert(codex.argv.some(arg => arg.startsWith("hooks.PostToolUse=")));
  assert(!codex.argv.some(arg => arg.startsWith("hooks.PostToolUseFailure=")));
});


test("Codex app-server receives mailbox overrides in its subcommand arguments", async () => {
  const result = await configure("codex", ["codex", "app-server", "-c", 'approval_policy="never"', "--listen", "ws://127.0.0.1:4545"], "/tmp/context.json", {});
  const subcommand = result.argv.indexOf("app-server");
  assert.equal(subcommand, 1);
  assert(!result.argv.includes("--dangerously-bypass-hook-trust"));
  assert(result.argv.findIndex(arg => arg.startsWith("mcp_servers.structure_mail=")) > subcommand);
  assert(result.argv.findIndex(arg => arg.startsWith("hooks.SessionStart=")) > subcommand);
  assert(result.argv.includes('approval_policy="never"'));
});


test("OpenCode starts with Kimi K3 and bootstraps only ordinary new chats", async () => {
  const plain = await configure("opencode", ["opencode", "--auto"], "/tmp/context.json", {});
  assert.equal(JSON.parse(plain.env.OPENCODE_CONFIG_CONTENT!).model, "openrouter/moonshotai/kimi-k3");
  assert.equal(plain.env.STRUCTURE_OPENCODE_MODEL, "openrouter/moonshotai/kimi-k3");
  assert.equal(plain.env.STRUCTURE_OPENCODE_BOOTSTRAP, "1");
  for (const flag of ["--session", "--session=saved", "-s", "--continue", "-c", "--prompt", "--prompt=hello"]) {
    const resumed = await configure("opencode", ["opencode", flag], "/tmp/context.json", {});
    assert.equal(resumed.env.STRUCTURE_OPENCODE_BOOTSTRAP, "0");
  }
  for (const flags of [["--model", "custom/a"], ["-m", "custom/a"], ["--model=custom/a"]]) {
    const custom = await configure("opencode", ["opencode", ...flags], "/tmp/context.json", {});
    assert.equal(custom.env.STRUCTURE_OPENCODE_MODEL, "custom/a");
  }
});
