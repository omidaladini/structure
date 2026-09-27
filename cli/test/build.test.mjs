import test from 'node:test';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
const {resolveHarnessVersions} = await tsImport('../src/harness-versions.ts', import.meta.url);

test('each build resolves exact releases afresh for use by both base images', async () => {
  let codex = '0.156.0';
  const calls = [];
  const registry = async (url, options) => {
    calls.push(url);
    assert(options.signal instanceof AbortSignal);
    assert.equal(options.cache, 'no-store');
    const pkg = decodeURIComponent(new URL(url).pathname.split('/')[1]);
    const versions = {'@anthropic-ai/claude-code':'2.1.283', '@openai/codex':codex, 'opencode-ai':'1.2.3'};
    assert(pkg in versions);
    return Response.json({version: versions[pkg]});
  };
  const first = await resolveHarnessVersions(registry);
  codex = '0.157.1';
  const second = await resolveHarnessVersions(registry);
  assert.equal(first.CODEX_VERSION, '0.156.0');
  assert.equal(second.CODEX_VERSION, '0.157.1');
  assert.equal(first.CLAUDE_CODE_VERSION, second.CLAUDE_CODE_VERSION);
  assert.equal(first.OPENCODE_VERSION, second.OPENCODE_VERSION);
  assert.equal(calls.length, 6);
});

test('unavailable registry or invalid release stops resolution without stale fallback', async () => {
  await assert.rejects(resolveHarnessVersions(async () => new Response('', {status:503})), /HTTP 503.*Build stopped/);
  await assert.rejects(resolveHarnessVersions(async () => Response.json({version:'latest'})), /invalid version/);
  await assert.rejects(resolveHarnessVersions(async () => Response.json({version:'1.0.0 --ignore-scripts'})), /invalid version/);
});
