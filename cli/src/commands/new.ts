import { mkdir, writeFile, access, symlink } from 'fs/promises';
import { join } from 'path';
import { loadConfig } from '../config.js';

export async function newApp(name: string): Promise<void> {
  const config = loadConfig();
  const appDir = join(config.apps_dir, name);

  // Check if app already exists
  try {
    await access(appDir);
    console.error(`Error: app '${name}' already exists at ${appDir}`);
    process.exit(1);
  } catch {
    // App doesn't exist, good
  }

  // Create directories
  await mkdir(join(appDir, 'src'), { recursive: true });
  await mkdir(join(appDir, 'db'), { recursive: true });

  // Create .structure config
  const structureConfig = {
    libs: {}
  };
  await writeFile(
    join(appDir, '.structure'),
    JSON.stringify(structureConfig, null, 2) + '\n'
  );

  // Create package.json
  const packageJson = {
    name: `@structure/${name}`,
    version: '0.0.1',
    private: true,
    type: 'module',
    scripts: {
      dev: 'tsx src/index.ts',
      build: 'tsc'
    },
    devDependencies: {
      '@types/node': '^22.0.0',
      tsx: '^4.19.0',
      typescript: '^5.6.0'
    }
  };
  await writeFile(
    join(appDir, 'package.json'),
    JSON.stringify(packageJson, null, 2) + '\n'
  );

  // Create tsconfig.json
  const tsConfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      outDir: 'dist',
      rootDir: 'src'
    },
    include: ['src']
  };
  await writeFile(
    join(appDir, 'tsconfig.json'),
    JSON.stringify(tsConfig, null, 2) + '\n'
  );

  // Create src/index.ts
  await writeFile(
    join(appDir, 'src', 'index.ts'),
    `console.log('Hello from ${name}');\n`
  );

  // Create setup.sh
  await writeFile(
    join(appDir, 'setup.sh'),
    `#!/bin/bash
# Setup script - runs on every container start
# Add dependencies here (they won't persist otherwise)

# System packages (use sudo)
# Alpine: sudo apk add --no-cache git curl
# Debian: sudo apt-get update && sudo apt-get install -y git curl

# Node dependencies
pnpm install --filter .
`
  );

  // Create run.sh
  await writeFile(
    join(appDir, 'run.sh'),
    `#!/bin/bash
# Run script - starts the app
# Executed by: ./structure run ${name}

# The container entrypoint has already run setup.sh.
pnpm dev
`
  );

  // Create .gitignore
  await writeFile(
    join(appDir, '.gitignore'),
    `# PostgreSQL data (persisted locally)
db/

# Claude state (history, sessions, memory)
.claude/

# Local credentials
.env
.env.*
!.env.example
secrets.yaml
*.key
*.pem

# Dependencies
node_modules/

# Build output
dist/
`
  );

  // One brief for every harness, with Claude compatibility via a relative symlink.
  await writeFile(
    join(appDir, 'AGENTS.md'),
    `# ${name}

## Environment

You are running inside a Docker container with limited access:
- This app directory: read-write
- Libraries in .structure: read-only (unless marked "write")
- Other agents share this workspace and may use the same mounted credentials. Keep secrets out of logs and source control.

## Web Server

Port 3000 in the container is mapped to a host port. Check the \`HOST_PORT\` environment variable:
\`\`\`sh
echo $HOST_PORT
\`\`\`

When you start a web server on port 3000, tell the user to open:
\`\`\`
http://localhost:$HOST_PORT
\`\`\`

## Installing Packages

You have full installation capabilities:

**npm packages:**
\`\`\`sh
pnpm add <package>        # Install and add to package.json (persists)
\`\`\`

**System tools:**
\`\`\`sh
# Alpine
sudo apk add --no-cache git curl ffmpeg

# Debian
sudo apt-get update && sudo apt-get install -y git curl ffmpeg
\`\`\`

Check which distro you're on with \`cat /etc/os-release\`.

## Important: Container is Ephemeral

System packages are lost when the container stops.

**To make system packages persist**, add them to \`setup.sh\`:
\`\`\`sh
#!/bin/bash
# Use apk (Alpine) or apt-get (Debian) depending on your container
if command -v apk >/dev/null 2>&1; then
  sudo apk add --no-cache git curl ffmpeg
else
  sudo apt-get update && sudo apt-get install -y git curl ffmpeg
fi
pnpm install --filter .
\`\`\`

The container runs setup.sh automatically at startup. So the workflow is:
1. Install what you need now
2. Add the same command to \`setup.sh\` so it's there next time

## Scripts

- \`setup.sh\` - Installs dependencies (system packages + npm). Called by the container entrypoint.
- \`run.sh\` - Starts the app. Starts the dev server after container setup.

From the host, use \`./structure run ${name}\` to execute run.sh.

## Internet Access

You have full network access. Use it to:
- Fetch assets: \`curl -O https://example.com/sprite.png\`
- Download from free game asset sites: opengameart.org, kenney.nl, itch.io
- Use any public API
- Install packages from npm/pypi/etc.

## Public Access & Authentication (ngrok)

From the host, \`./structure expose ${name}\` publishes this app on the internet
via ngrok. You can control who is allowed in by creating a **\`traffic-policy.yml\`**
in this app directory. If that file exists, \`expose\` uses it; otherwise it falls
back to basic auth (user \`admin\`).

**You (in the container) can write this file** — it lives in the app dir.
But it only takes effect when the **host** runs \`./structure expose ${name}\` (that
starts/restarts ngrok and re-reads the policy). ngrok runs on the host, outside
this container, so you cannot apply it yourself — after editing, tell the user to
re-run \`./structure expose ${name}\`.

**Option 1 — Google Sign-In, restricted to specific accounts.**
Uses ngrok's managed Google OAuth (nothing to register in Google Cloud). The
\`oauth\` action only authenticates; a separate expression rule enforces the email
whitelist (the \`oauth\` action has no \`allow_emails\` field — putting one there is
an error). Write \`traffic-policy.yml\`:

\`\`\`yaml
on_http_request:
  - actions:
      - type: oauth
        config:
          provider: google
  - expressions:
      # 403 anyone whose authenticated email isn't in the allowed list.
      # Single account: use  != 'you@example.com'  instead of the 'in [...]' form.
      - "!(actions.ngrok.oauth.identity.email in ['a@example.com', 'b@example.com'])"
    actions:
      - type: custom-response
        config:
          status_code: 403
          content: "Access denied. This app is restricted to authorized accounts."
\`\`\`

**Option 2 — simple basic auth (shared username + password).**
The \`\${PASSWORD}\` placeholder is substituted by the host from its ngrok secrets
at expose time — leave it literally as \`\${PASSWORD}\`, don't hardcode a password:

\`\`\`yaml
on_http_request:
  - actions:
      - type: basic-auth
        config:
          realm: Protected
          credentials:
            - admin:\${PASSWORD}
\`\`\`

Omitting \`traffic-policy.yml\` entirely gives you this basic-auth behavior by
default. Emails/usernames in the policy are not secrets, but note the file is in
the app dir, so it is committed with the app unless gitignored.

## Headless Browser Testing

Chromium is pre-installed. Use Puppeteer to test your web apps:

\`\`\`sh
pnpm add puppeteer
\`\`\`

\`\`\`typescript
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/chromium-browser',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu']
});
const page = await browser.newPage();
await page.goto('http://localhost:3000');

// Check for console errors
page.on('console', msg => console.log('Browser:', msg.text()));
page.on('pageerror', err => console.error('Page error:', err.message));

// Take screenshot
await page.screenshot({ path: 'screenshot.png' });

// Interact with the page
await page.keyboard.press('ArrowRight');
await page.mouse.click(400, 300);

await browser.close();
\`\`\`

**Always test your web apps before saying you're done!**

## PostgreSQL Database

PostgreSQL is running and ready. **No databases exist by default** - create what you need:

\`\`\`sh
# Create a database
createdb myapp

# Connect to it
psql myapp

# Create tables
psql myapp -c "CREATE TABLE users (id serial PRIMARY KEY, name text)"
\`\`\`

**Connection string format:** \`postgresql://dev@localhost/YOUR_DB_NAME\`

**Data persists** in the \`db/\` folder (gitignored). Your databases survive container restarts.

## Available Libraries

Check \`.structure\` file for configured library access.
`
  );

  await symlink('AGENTS.md', join(appDir, 'CLAUDE.md'));

  console.log(`Created app: ${appDir}`);
  console.log(`  - .structure (permissions config)`);
  console.log(`  - .gitignore`);
  console.log(`  - package.json`);
  console.log(`  - tsconfig.json`);
  console.log(`  - src/index.ts`);
  console.log(`  - setup.sh (install dependencies)`);
  console.log(`  - run.sh (start the app)`);
  console.log(`  - db/ (PostgreSQL data, gitignored)`);
  console.log(`  - AGENTS.md (shared harness context)`);
  console.log(`  - CLAUDE.md -> AGENTS.md`);
}
