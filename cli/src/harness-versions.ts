// Resolve once per Structure build so both base images install the same releases.
// Exact build arguments let Docker keep install layers only while versions match.
const PACKAGES = {
  CLAUDE_CODE_VERSION: '@anthropic-ai/claude-code',
  CODEX_VERSION: '@openai/codex',
  OPENCODE_VERSION: 'opencode-ai',
} as const;
export type HarnessVersions = Record<keyof typeof PACKAGES, string>;
export async function resolveHarnessVersions(fetcher: typeof fetch = fetch): Promise<HarnessVersions> {
  const entries = await Promise.all(Object.entries(PACKAGES).map(async ([arg, pkg]) => {
    try {
      const response = await fetcher(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(`registry returned HTTP ${response.status}`);
      const metadata = await response.json() as {version?: unknown};
      if (typeof metadata.version !== 'string' ||
          !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(metadata.version))
        throw new Error('registry returned an invalid version');
      return [arg, metadata.version];
    } catch (error) {
      throw new Error(`Could not resolve ${pkg}: ${error instanceof Error ? error.message : String(error)}. Build stopped before changing images; check registry connectivity and retry.`);
    }
  }));
  return Object.fromEntries(entries) as HarnessVersions;
}
