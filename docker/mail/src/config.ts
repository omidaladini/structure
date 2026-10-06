import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
const base = dirname(fileURLToPath(import.meta.url));
const shell = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const toml = (value: unknown): string =>
  Array.isArray(value)
    ? "[" + value.map(toml).join(",") + "]"
    : value && typeof value === "object"
      ? "{" +
        Object.entries(value)
          .map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`)
          .join(",") +
        "}"
      : JSON.stringify(value);
export const mailboxHookCommand = (file: string) =>
  [process.execPath, join(base, "hook.mjs"), file].map(shell).join(" ");
export async function configure(
  harness: string,
  argv: string[],
  file: string,
  env: NodeJS.ProcessEnv,
) {
  const hook = mailboxHookCommand(file);
  const hooks: Record<string, any> = {};
  for (const name of [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "Stop",
    "PreToolUse",
    "PostToolUse",
    "PermissionRequest",
  ])
    hooks[name] = [{ hooks: [{ type: "command", command: hook, timeout: 5 }] }];
  const bridge = {
    command: process.execPath,
    args: [join(base, "bridge.mjs"), file],
  };
  if (harness === "claude") {
    hooks.PostToolUseFailure = [{ hooks: [{ type: "command", command: hook, timeout: 5 }] }];
    hooks.CwdChanged = [{ hooks: [{ type: "command", command: hook, timeout: 5 }] }];
    hooks.FileChanged = [
      {
        hooks: [
          { type: "command", command: hook, asyncRewake: true, timeout: 5 },
        ],
      },
    ];
    hooks.Notification = [
      {
        matcher: "^(idle_prompt|elicitation_dialog|elicitation_url_dialog)$",
        hooks: [{ type: "command", command: hook, timeout: 5 }],
      },
    ];
    const settings = join(dirname(file), "claude-settings.json"),
      mcp = join(dirname(file), "claude-mcp.json");
    const rest = argv.slice(1);
    let explicit: Record<string, any> = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] !== "--settings" && !rest[i].startsWith("--settings=")) continue;
      const inline = rest[i].startsWith("--settings=");
      const value = inline ? rest[i].slice(11) : rest[i + 1];
      if (!value) throw new Error("--settings requires a file or JSON object");
      explicit = JSON.parse(value.trim().startsWith("{") ? value : await readFile(value, "utf8"));
      rest.splice(i, inline ? 1 : 2);
      i--;
    }
    const mergedHooks = { ...explicit.hooks };
    for (const [name, values] of Object.entries(hooks))
      mergedHooks[name] = [...(mergedHooks[name] || []), ...values];
    await writeFile(settings, JSON.stringify({
      ...explicit,
      hooks: mergedHooks,
      permissions: { ...explicit.permissions, allow: [...(explicit.permissions?.allow || []), "mcp__structure_mail__*"] },
    }), { mode: 0o600 });
    await writeFile(
      mcp,
      JSON.stringify({ mcpServers: { structure_mail: { ...bridge, alwaysLoad: true } } }),
      { mode: 0o600 },
    );
    return {
      argv: [
        argv[0],
        "--settings",
        settings,
        "--mcp-config",
        mcp,
        ...rest,
      ],
      env,
    };
  }
  if (harness === "codex") {
    const trust = argv[1] === "app-server" || argv.includes("--dangerously-bypass-hook-trust")
      ? [] : ["--dangerously-bypass-hook-trust"];
    const extra = ["-c", `mcp_servers.structure_mail=${toml(bridge)}`];
    for (const [event, value] of Object.entries(hooks))
      extra.push("-c", `hooks.${event}=${toml(value)}`);
    // app-server has its own -c parser. Root-level -c options are accepted by
    // the CLI but do not populate this subcommand's effective configuration.
    const split = argv[1] === "app-server" ? 2 : 1;
    return { argv: [argv[0], ...trust, ...argv.slice(1, split), ...extra, ...argv.slice(split)], env };
  }
  const existing = env.OPENCODE_CONFIG_CONTENT
    ? JSON.parse(env.OPENCODE_CONFIG_CONTENT)
    : {};
  const overlay = {
    ...existing,
    model: existing.model || "openrouter/moonshotai/kimi-k3",
    mcp: {
      ...existing.mcp,
      structure_mail: {
        type: "local",
        command: [bridge.command, ...bridge.args],
        enabled: true,
      },
    },
    permission: {
      ...(typeof existing.permission === "object" ? existing.permission : {}),
      "structure_mail_*": "allow",
    },
    plugin: [
      ...(existing.plugin || []),
      "file://" + join(base, "opencode-plugin.mjs"),
    ],
  };
  const modelFlag = argv.findIndex(arg => arg === "--model" || arg === "-m");
  const model = argv.find(arg => arg.startsWith("--model="))?.slice(8) || (modelFlag >= 0 ? argv[modelFlag + 1] : overlay.model);
  return {
    argv,
    env: {
      ...env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay),
      STRUCTURE_MAIL_CONTEXT: file,
      STRUCTURE_OPENCODE_BOOTSTRAP: argv.some(arg => /^(--session(?:=|$)|-s$|--continue$|-c$|--prompt(?:=|$))/.test(arg)) ? "0" : "1",
      STRUCTURE_OPENCODE_MODEL: model,
    },
  };
}
