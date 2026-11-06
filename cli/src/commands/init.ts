import { HARNESSES, seedHarnessFiles } from '../harness.js';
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

  let configured = false;
  try {
    await access(configPath);
    configured = true;
  } catch {
    // Config doesn't exist, continue with setup.
  }
  if (configured) {
    console.log('~/.structure/config.yaml already exists.');
    const answer = await prompt('Reconfigure? (y/N)', 'n');
    if (answer.toLowerCase() !== 'y') {
      for (const harness of Object.values(HARNESSES)) await seedHarnessFiles(harness);
      console.log('Keeping existing configuration; ensured harness defaults exist.');
      return;
    }
  }

  console.log('Setting up ~/.structure/\n');

  // Get configuration values
  const defaultAppsDir = join(STRUCTURE_HOME, 'apps');
  const defaultLibsDir = join(STRUCTURE_HOME, 'libs');

  const appsDir = await prompt('Apps directory', defaultAppsDir);
  const libsDir = await prompt('Libs directory', defaultLibsDir);
  const dockerImage = await prompt('Docker image', 'structure:latest');
  const developerName = await prompt('Developer name (mailbox)', 'Developer');
  const ngrokDomain = await prompt('ngrok domain (optional, press enter to skip)');

  // Create directories
  await mkdir(STRUCTURE_HOME, { recursive: true });
  for (const harness of Object.values(HARNESSES)) await seedHarnessFiles(harness);

  // Create apps and libs directories if they don't exist
  await mkdir(appsDir, { recursive: true });
  await mkdir(libsDir, { recursive: true });

  // Write config.yaml
  let configContent = `# Structure configuration
apps_dir: ${appsDir}
libs_dir: ${libsDir}
docker_image: ${dockerImage}
remote_control: true
developer_name: ${JSON.stringify(developerName)}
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
# Optional: enable Telegram forwarding in the Mailbox tab
# telegram:
#   bot_token: "123456:your-bot-token"
#   chat_id: "123456789"
`
    );
  }

  console.log('\nCreated:');
  console.log(`  ~/.structure/config.yaml`);
  console.log(`  ~/.structure/secrets.yaml.example`);
  for (const harness of Object.values(HARNESSES)) console.log(`  ~/.structure/${harness.sharedDirName}/`);
  console.log(`  ${appsDir}/`);
  console.log(`  ${libsDir}/`);
  console.log('\nNext steps:');
  console.log('  1. Copy ~/.structure/secrets.yaml.example to ~/.structure/secrets.yaml');
  console.log('  2. Fill in your ngrok credentials in secrets.yaml');
  console.log('  3. Run: ./structure setup --harness <claude|codex|opencode> (to sign in)');
  console.log('  4. Run: ./structure new <app-name> (to create your first app)');
}
