import { build } from "esbuild";
await build({
  entryPoints: [
    "daemon",
    "external",
    "supervisor",
    "wrapper",
    "bridge",
    "hook",
    "monitor",
    "observe-panel",
    "opencode-plugin",
    "codex-engine",
    "web-server",
    "persistent",
    "attach",
    "codex-attach",
    "codex-session",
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

await build({ entryPoints: ['web/client.ts'], outfile: 'dist/web/client.js', bundle: true, platform: 'browser', target: 'es2022', format: 'esm', minify: true });
const { copyFile, mkdir } = await import('node:fs/promises');
await mkdir('dist/web', { recursive: true });
for (const file of ['index.html', 'style.css', 'icon.svg']) await copyFile('web/' + file, 'dist/web/' + file);
