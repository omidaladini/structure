# Structure

A CLI tool for running [Claude Code](https://docs.anthropic.com/en/docs/claude-code) in isolated Docker containers. Each app gets its own sandboxed environment with Node.js, PostgreSQL, Chromium, and full network access.

Claude runs with `--dangerously-skip-permissions` inside the container, so it can install packages, run commands, and build your app without prompts — while staying isolated from your host system.

## Prerequisites

- [Node.js](https://nodejs.org/) (v22+)
- [Docker](https://www.docker.com/products/docker-desktop/)

## Install

```sh
git clone <this-repo> && cd structure
cd cli && npm install
```

## Setup

**1. Build the Docker image:**

```sh
./structure build
```

This builds an Alpine-based image with Node.js, pnpm, Claude Code, PostgreSQL, and Chromium.

**2. Initialize your config:**

```sh
./structure init
```

This creates `~/.structure/` and asks for your apps/libs directories. Defaults to `~/.structure/apps` and `~/.structure/libs`.

**3. Authenticate Claude:**

```sh
./structure setup
```

Opens a browser for Claude OAuth. Credentials are saved to `~/.structure/claude/` and shared across all containers.

Alternatively, if you have an `ANTHROPIC_API_KEY` set in your environment, you can skip this step — the key is passed into containers automatically.

## Usage

### Create an app

```sh
./structure new my-app
```

Creates a new app in your apps directory with `package.json`, `tsconfig.json`, `setup.sh`, `run.sh`, and a `CLAUDE.md` that gives Claude context about the container environment.

### Run Claude on an app

```sh
./structure claude my-app
```

Starts an interactive Claude Code session inside a Docker container. The container mounts your app directory (read-write) and any configured libraries.

Pass extra args to Claude:

```sh
./structure claude my-app --resume
./structure claude my-app -p "add a login page"
```

### Other commands

```sh
./structure shell my-app          # Open a shell in the container
./structure exec my-app "ls -la"  # Run a one-off command
./structure run my-app            # Execute the app's run.sh
./structure expose my-app         # Expose via ngrok (requires ngrok + secrets config)
./structure build                 # Rebuild the Docker image
./structure build --no-cache      # Rebuild from scratch (updates Claude Code)
```

## How it works

Each app runs in its own Docker container with:

- **Port mapping**: Container port 3000 is mapped to a deterministic host port (based on app name)
- **Volume mounts**: App directory, shared libraries, Claude credentials, and workspace config
- **PostgreSQL**: Running inside the container, data persisted in `<app>/db/`
- **Chromium**: Pre-installed for headless browser testing via Puppeteer

The container is ephemeral — system packages installed with `apk` are lost on restart. Add them to `setup.sh` to make them persist.

### Shared libraries

Apps can depend on shared libraries. Configure this in the app's `.structure` file:

```json
{
  "libs": {
    "shared-ui": "read",
    "common": "write"
  }
}
```

Libraries are mounted into the container and included in the pnpm workspace.

Create a new library with:

```sh
./structure lib my-lib
```

## Configuration

`./structure init` creates `~/.structure/config.yaml`:

```yaml
apps_dir: ~/.structure/apps       # Where apps are stored
libs_dir: ~/.structure/libs       # Where shared libraries are stored
docker_image: structure:latest    # Docker image name (default)
ngrok_domain: app.example.com     # Optional — custom domain for expose
remote_control: true              # Open a resumable remote session by default
```

Every `structure claude <app>` starts a named remote session (default name
`<app>-<timestamp>`) that you can continue from the Claude app. Override the name
by passing Claude's own flag — `structure claude <app> --remote-control my-name` —
or disable it for a single run with `structure claude <app> --no-remote`. Set
`remote_control: false` in config to turn it off by default.

### Exposing apps with ngrok

The `expose` command makes an app accessible over the internet via [ngrok](https://ngrok.com/). This is optional — skip this if you don't need it.

1. Install ngrok: `brew install ngrok` (or see [ngrok.com](https://ngrok.com/download))
2. Create `~/.structure/secrets.yaml`:

```yaml
ngrok:
  authtoken: your-ngrok-authtoken
  password: your-basic-auth-password
```

3. Run `./structure expose my-app`

Apps are protected with basic auth by default (user: `admin`, password from secrets). You can add a custom `traffic-policy.yml` in your app directory to override this.

If `ngrok_domain` is set in config, apps are exposed at `<app-name>.<ngrok_domain>`.

## File structure

```
~/.structure/
  config.yaml          # Apps/libs directories, Docker image name
  secrets.yaml         # ngrok credentials (for expose command)
  claude/              # Claude OAuth credentials
  claude.json          # Claude config

<apps_dir>/
  my-app/
    .structure         # Library dependencies
    setup.sh           # Runs on container start (install deps)
    run.sh             # Start the app
    CLAUDE.md          # Context for Claude about the environment
    src/
    db/                # PostgreSQL data (gitignored)
```
