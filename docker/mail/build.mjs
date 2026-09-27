import { build } from "esbuild";
await build({
  entryPoints: [
    "daemon",
    "supervisor",
    "wrapper",
    "bridge",
    "hook",
    "monitor",
    "opencode-plugin",
  ].map((n) => "src/" + n + ".ts"),
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "external",
  sourcemap: true,
});
