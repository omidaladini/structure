import { mkdir, writeFile, access } from 'fs/promises';
import { join } from 'path';
import { createInterface } from 'readline';
import { STRUCTURE_HOME } from '../config.js';

async function prompt(question: string, defaultValue?: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const displayQuestion = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;

  return new Promise((resolve) => {
    rl.question(displayQuestion, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

export async function init(): Promise<void> {
  const configPath = join(STRUCTURE_HOME, 'config.yaml');

  // Check if already initialized
  try {
    await access(configPath);
    console.log('~/.structure/config.yaml already exists.');
    const answer = await prompt('Reconfigure? (y/N)', 'n');
    if (answer.toLowerCase() !== 'y') {
      console.log('Keeping existing configuration.');
      return;
    }
  } catch {
    // Config doesn't exist, continue with setup
  }

  console.log('Setting up ~/.structure/\n');

  // Get configuration values
  const defaultAppsDir = join(STRUCTURE_HOME, 'apps');
  const defaultLibsDir = join(STRUCTURE_HOME, 'libs');

  const appsDir = await prompt('Apps directory', defaultAppsDir);
  const libsDir = await prompt('Libs directory', defaultLibsDir);
  const dockerImage = await prompt('Docker image', 'structure:latest');
  const ngrokDomain = await prompt('ngrok domain (optional, press enter to skip)');

  // Create directories
  await mkdir(STRUCTURE_HOME, { recursive: true });
  await mkdir(join(STRUCTURE_HOME, 'claude'), { recursive: true });

  // Create apps and libs directories if they don't exist
  await mkdir(appsDir, { recursive: true });
  await mkdir(libsDir, { recursive: true });

  // Write config.yaml
  let configContent = `# Structure configuration
apps_dir: ${appsDir}
libs_dir: ${libsDir}
docker_image: ${dockerImage}
remote_control: true
`;

  if (ngrokDomain) {
    configContent += `ngrok_domain: ${ngrokDomain}\n`;
  }

  await writeFile(configPath, configContent);

  // Create secrets.yaml.example
  const secretsExamplePath = join(STRUCTURE_HOME, 'secrets.yaml.example');
  try {
    await access(secretsExamplePath);
  } catch {
    await writeFile(
      secretsExamplePath,
      `# Rename to secrets.yaml and fill in your values
ngrok:
  authtoken: your-ngrok-authtoken
  password: your-basic-auth-password
`
    );
  }

  // Create Claude settings with bypassPermissions (covers subagents too)
  const claudeSettingsPath = join(STRUCTURE_HOME, 'claude', 'settings.json');
  try {
    await access(claudeSettingsPath);
  } catch {
    await writeFile(claudeSettingsPath, JSON.stringify({
      permissions: { defaultMode: 'bypassPermissions' }
    }, null, 2));
  }

  // Create empty .claude.json if it doesn't exist
  const claudeJsonPath = join(STRUCTURE_HOME, 'claude.json');
  try {
    await access(claudeJsonPath);
  } catch {
    await writeFile(claudeJsonPath, '{}');
  }

  console.log('\nCreated:');
  console.log(`  ~/.structure/config.yaml`);
  console.log(`  ~/.structure/secrets.yaml.example`);
  console.log(`  ~/.structure/claude/`);
  console.log(`  ${appsDir}/`);
  console.log(`  ${libsDir}/`);
  console.log('\nNext steps:');
  console.log('  1. Copy ~/.structure/secrets.yaml.example to ~/.structure/secrets.yaml');
  console.log('  2. Fill in your ngrok credentials in secrets.yaml');
  console.log('  3. Run: ./structure setup (to configure Claude auth)');
  console.log('  4. Run: ./structure new <app-name> (to create your first app)');
}
