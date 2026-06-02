import { readFile, writeFile, access } from 'fs/promises';
import { join } from 'path';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { loadConfig, loadSecrets } from '../config.js';
import { getPortForApp } from '../docker.js';

async function generateTrafficPolicy(appDir: string, password: string, defaultPolicyPath: string): Promise<{ path: string; isAppSpecific: boolean }> {
  // Check for app-specific policy first
  const appPolicyPath = join(appDir, 'traffic-policy.yml');
  let templatePath: string;
  let isAppSpecific = false;

  try {
    await access(appPolicyPath);
    templatePath = appPolicyPath;
    isAppSpecific = true;
  } catch {
    // Use default policy - create one if it doesn't exist
    try {
      await access(defaultPolicyPath);
      templatePath = defaultPolicyPath;
    } catch {
      // Create default traffic policy
      const defaultPolicy = `on_http_request:
  - actions:
      - type: basic-auth
        config:
          realm: Protected
          credentials:
            - admin:\${PASSWORD}
`;
      await writeFile(defaultPolicyPath, defaultPolicy);
      templatePath = defaultPolicyPath;
    }
  }

  const template = await readFile(templatePath, 'utf-8');
  const policy = template.replace(/\$\{PASSWORD\}/g, password);
  const tmpPath = join(tmpdir(), `structure-traffic-policy-${Date.now()}.yml`);
  await writeFile(tmpPath, policy);
  return { path: tmpPath, isAppSpecific };
}

export async function exposeApp(appName: string): Promise<void> {
  const config = loadConfig();
  const secrets = loadSecrets();
  const appDir = join(config.apps_dir, appName);

  // Check app exists
  try {
    await access(appDir);
  } catch {
    console.error(`Error: app '${appName}' not found at ${appDir}`);
    process.exit(1);
  }

  const port = getPortForApp(appName);

  // Default traffic policy location
  const defaultPolicyPath = join(config.apps_dir, '..', 'traffic-policy.yml');

  // Generate traffic policy with password substituted
  const { path: policyPath, isAppSpecific } = await generateTrafficPolicy(appDir, secrets.ngrok.password, defaultPolicyPath);

  // Determine domain
  const domain = config.ngrok_domain ? `${appName}.${config.ngrok_domain}` : undefined;

  if (domain) {
    console.log(`Exposing ${appName} on https://${domain}`);
  } else {
    console.log(`Exposing ${appName} (ngrok will assign a random URL)`);
  }
  console.log(`Local port: ${port}`);
  if (isAppSpecific) {
    console.log(`Auth: custom policy (${appDir}/traffic-policy.yml)`);
  } else {
    console.log('Auth: basic auth (user: admin)');
  }
  console.log('---');

  // Build ngrok args
  const ngrokArgs = ['http'];
  if (domain) {
    ngrokArgs.push('--url', domain);
  }
  ngrokArgs.push(
    '--traffic-policy-file', policyPath,
    '--authtoken', secrets.ngrok.authtoken,
    String(port)
  );

  // Run ngrok
  const ngrok = spawn('ngrok', ngrokArgs, { stdio: 'inherit' });

  ngrok.on('error', (err) => {
    console.error('Failed to start ngrok:', err.message);
    console.error('Make sure ngrok is installed: brew install ngrok');
    process.exit(1);
  });

  ngrok.on('close', (code) => process.exit(code ?? 0));
}
