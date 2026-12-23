# Structure

Run Claude Code, Codex and OpenCode side by side in one Docker workspace per app.
Agents share the project files, PostgreSQL and a mailbox. Use **Observe** to
let one agent review another's work, or open the same Codex conversation in
a browser. Everything runs locally except the providers and services you connect.

[Setup](#setup) · [Usage](#usage) · [Codex web chat](#codex-web-chat-preview) ·
[Peek and Watch](#pair-programming-with-peek-and-watch) · [ChatGPT integration](docs/mcp.md)

> **Use trusted projects and agents.** The harnesses approve commands automatically.
> They have network access, passwordless sudo inside the container and write
> access to mounted project files. Agents in one workspace can access each
> other's mounted credentials. Review setup scripts and back up work before launch.

Each harness runs with its automatic approval mode inside the container: Claude uses `--dangerously-skip-permissions`, Codex uses `--dangerously-bypass-approvals-and-sandbox`, and OpenCode uses `--auto`.

Codex defaults to `gpt-6-astra`. New app homes receive this setting automatically; older homes without a model setting receive it when Codex starts. Explicit model settings and saved conversations retain their selected model.

## Prerequisites

- Linux or [macOS with Docker Desktop](#docker-desktop-on-macos), Bash, Git and an interactive terminal
- [Node.js](https://nodejs.org/) 22.13 or newer with npm
- [Docker](https://www.docker.com/) with a running daemon accessible to your user
- A provider account for each harness you want to use

## Install

```sh
git clone https://github.com/omidaladini/structure.git
cd structure
npm ci --prefix cli
./structure
```

Run the following commands from the repository root. Where examples use
`structure` on its own, use `./structure` unless the checkout is on your PATH.

### Docker Desktop on macOS

Install [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/)
for your processor. Open it from a logged-in Mac desktop, complete first-run
setup and wait for the engine to start. Check that `docker info` shows the
local Docker Desktop engine before using Structure over SSH.
Keep the checkout, apps and libraries under your home
directory, or allow their locations in Docker Desktop’s file sharing settings.
Run Structure as your normal user. The CLI runs on the Mac and the agents,
Zellij, PostgreSQL and mailbox run in Linux containers.

Persistent workspaces keep their generated configuration in private
directories under `~/.structure/runtime/`. This includes the mailbox settings
and any configured Telegram credentials. Use `./structure stop <app>` to
remove the container and its generated files. Keep those files in place when
restarting Docker Desktop.

Run `./structure build` on the Mac before launching a workspace. Both images
use Docker's native architecture by default. Rebuild older images to pick up
the entrypoint that handles private files on Mac shares. If a cloud Mac reports
`kern.hv_support: 0` from `sysctl kern.hv_support`, the Docker Desktop engine
cannot run there. See [Docker’s virtualization check](https://docs.docker.com/desktop/troubleshoot-and-support/troubleshoot/topics/).

**Tested on Apple silicon.** The local workspace checks passed on an Apple M2
running macOS 27.3 and Docker Desktop 4.103.0 with native ARM64 Alpine and Debian
images. Intel Macs and live provider integrations remain untested on macOS.

To run the checks from a full checkout with Python 3.9+ and Docker Desktop running, use

```sh
./cli/test/desktop-smoke.sh
```

This installs CLI dependencies, runs host checks and builds both standard
image tags. It runs the Linux file-reader tests inside Debian, checks all
three agent binaries with disposable credentials, verifies project writes,
tests local mailbox and file access, and attaches a second terminal to live
Zellij tabs. It checks the private web link and PostgreSQL data after a
restart, temporary folder cleanup and container recreation.
Installation and builds need network access. The workspace tests use synthetic
data and require no provider account or public tunnel.

For a final interactive check, create a disposable app with `./structure new demo`,
run `./structure start demo`, detach and reattach, then open the private link
from `./structure web demo`. Verify edits and history after `./structure stop demo`
and a fresh start. Test provider logins, live agent conversations, Peek and
Watch notifications, and any external tunnels separately when ready.

## Setup

**1. Build the Docker image:**

```sh
./structure build
```

This builds Alpine (`structure:latest`) and Debian (`structure:debian`) images with
Node.js, pnpm, all three harnesses, Zellij, PostgreSQL, and Chromium. Each build
checks npm for the current harness releases and installs the same exact versions
in both images; unchanged versions can reuse cached layers. Registry lookup
failures stop the build rather than silently keeping older harnesses. Existing
containers retain their installed versions until recreated. Set
`"image": "structure:debian"` in an app’s `.structure` file when it needs apt or glibc.

**2. Initialize your config:**

```sh
./structure init
```

This creates `~/.structure/` and asks for your apps/libs directories. Defaults to `~/.structure/apps` and `~/.structure/libs`.

**3. Sign in:**

Codex and OpenCode can sign in directly in their tabs after `./structure start <app>`.
Codex opens its native sign-in screen. OpenCode offers `/connect` and needs
network access to install dependencies on first launch. This can take about a
minute on Docker Desktop. Both harnesses save credentials between sessions.
Claude uses setup. The Codex and OpenCode setup commands below are optional.

```sh
./structure setup                     # Claude (default)
./structure setup --harness codex my-app
./structure setup --harness opencode
```

Follow the login instructions in the terminal. The optional Codex setup command uses device-code login;
open the displayed link in your host browser. Device-code login must be enabled
for your account or workspace. See the [Codex authentication documentation](https://learn.chatgpt.com/docs/auth).

Claude and OpenCode credentials persist under `~/.structure/<harness>/` and
are shared across their app containers. Codex uses an independent login for each
app, stored in `~/.structure/codex/apps/<app>/`. Authenticate each Codex app once;
its credentials, settings, and history persist across container restarts.
Host Codex (`~/.codex`) and other apps have separate logins. Legacy shared Codex
credentials are never copied into new app homes.

Codex setup requires the app name and uses the same container name as an app
launch, preventing setup from running alongside that app container. Stop the app
container before setup. `setup` can run before `init` and seeds missing settings
without overwriting existing files.

The launch commands pass through `ANTHROPIC_API_KEY` for Claude,
`OPENAI_API_KEY` for Codex, and both for OpenCode. Codex and OpenCode can launch without credential files;
their native flows create them in persistent directories. Claude still requires setup. Keep `cli_auth_credentials_store = "file"` in each
app's Codex `config.toml`.

**4. Start your first workspace**

```sh
./structure new my-app
./structure start my-app
```

Select a single harness or press **4** for all three. Inside All, press
**Ctrl+Y** followed by **1–5** to switch tabs or **q** to close the agents
and return to the menu. Choose **0** there to detach. Use
`./structure start my-app` to return, or `./structure stop my-app` to shut
down the workspace. Cloudflare, ngrok, ChatGPT and Telegram are optional.

### Migrating an existing Codex container

Older containers have ephemeral Codex history and a shared individual-file auth
mount. **Preserve history before stopping or recreating one.** No automatic credential migration is performed.

For each app:

1. Stop any manually launched Codex remote daemon and preserve its Codex sessions
   and SQLite state while the old container still exists. SQLite databases need
   consistent snapshots, not copies of a live database without its WAL.
2. Restore conversation state into `~/.structure/codex/apps/<app>/`, keeping that
   directory private. Do not restore `auth.json`, remote sockets, or copied login
   caches. Retain an untouched backup until the restored history is verified.
3. Stop the old app container, then run `./structure setup --harness codex <app>`
   and complete a fresh device login. Run `./structure codex <app>` to start again.

If Codex is signed out, leave its TUI with Ctrl+C. Host recovery uses `codex login`
from the host shell; app recovery uses the app-specific setup above. This CLI
version does not accept `/login` in the chat.

The [official concurrency guidance](https://learn.chatgpt.com/docs/auth/ci-cd-auth)
warns against sharing one managed login across concurrent jobs or machines.
Copying a credential file creates another user of the same login. Each app's full
Codex directory is mounted so atomic credential replacement remains visible and
refresh writes persist. Manually starting extra Codex processes in a container
still requires care; this change does not implement a central refresh broker.

Mobile pairing through Linux `codex remote-control` remains experimental. The
[documented mobile workflow](https://learn.chatgpt.com/docs/remote-connections)
uses the desktop app on macOS or Windows. Structure does not start a Codex remote
daemon automatically, and this credential fix does not certify phone history
synchronization.

## Codex web chat (preview)

All harnesses follow the same launcher lifecycle. Selecting Codex or All starts
the Codex TUI and its app-server together; exiting that session stops both. The
native Codex tab and `/codex/` web chat share that conversation while it is open.
The menu, Claude, OpenCode, and browser visits do not start a Codex backend.
The browser shows streaming replies, expandable tool activity, earlier messages,
and a read-only sub-agent drawer with names, tasks, status, and child transcripts.
Chat opens with up to 20 recent entries. Scroll up for older pages or expand
a tool result for its full output. See [browser history](docs/browser-history.md)
for caching, limits and reconnect behavior.

The sidebar’s **Activity** page is a live Codex execution trace. It starts with
collapsed agent rows beneath a full-session density minimap. Expand agents and
turns to inspect their operations. Overlapping work has stable, separate lanes;
late events do not shuffle existing lanes. Pixel-based semantic zoom groups dense
short operations while preserving idle gaps and marking failures. Zoom in to reveal
individual operations, including millisecond events. Ctrl-wheel preserves the time
under the cursor.

Click a span for its persistent inspector (beside the chart on desktop, below on
smaller screens): source timestamps, measured/inferred timing quality, command/output
previews, copy buttons, established relationships and the retained raw trace event.
Its compact turn table separates cumulative operation duration from wall-clock
coverage, shows overlap and unattributed time, and labels inferred placement.
Category coverages overlap and must not be added together. Tooltips
show operation, time, status, agent and turn. Click the error count to reveal the
latest failure, then use previous/next error controls. Session/retained error counts
are distinct from errors in the visible window.

Use the minimap to click, drag, or resize the visible range across multi-day sessions.
It shows the session’s entire elapsed duration, but cannot recover expired detail:
hatched older regions have no retained spans, and empty regions are not proof of
idleness. Use 1-minute through 1-hour windows or Full run, and **Jump to Live** to
resume following. Panning, zooming and selecting an operation hold the historical
view stable while events arrive. Expanded operations sort by completion time, with
ongoing work at the bottom in start order. Scrolling up pauses automatic scrolling.
Rows remain virtualized, and reorder animations respect reduced-motion preferences.

Native item timestamps are used where Codex supplies them. Child history and
background processes have a passive polling fallback; sampled boundaries can lag.
Items found only in completed history appear as explicitly untimed markers with
native duration when available. Structure also reads Codex’s existing local runtime
log database to show preparation markers, request lifecycles, and output-item
observations. In-flight requests with unknown internal state use muted waiting
colors. Purple is reserved for observed output streams and reasoning event ticks;
output-item lifetimes alone do not establish continuous generation. Point events
have timestamps, not claimed 0ms execution durations. Hook durations are reported
separately from their second-resolution timestamp placement. Counts cover observed
request attempts within retained history. Logs flush asynchronously, so intervals
may be backfilled at their original timestamps. Provider first-token time, queueing,
network-only latency, hidden reasoning and GPU compute cannot be separated by these
sources. Unsupported telemetry remains unavailable; monitoring never resumes a child
or changes Codex logging.

Recording continues with the browser closed and retains up to 24 hours, bounded to
8,000 spans and approximately 6 million serialized characters. Counts cover retained
observations. Existing coarse history is migrated as labelled legacy intervals.
Disconnects freeze the clock; recording gaps remain explicit. Observability does
not change harness startup or shutdown, and opening Activity cannot start Codex.
A web-only upgrade can also observe an older running engine through its existing
event stream and cached state. This compatibility recorder retires automatically
when the engine provides native traces. Existing local runtime logs backfill model
phases, including intervals that were previously labelled awaiting runtime events.
The adapter exports structural lifecycle metadata, never raw log bodies, prompts,
request headers, or generated tool arguments.
Commands show their outcome and duration; tool results, code blocks, and live plans
remain expandable or readable in the chat. A message sent during work steers the active turn.

```sh
./structure start my-app
./structure web my-app     # prints the browser URL
./structure stop my-app    # explicitly stops and removes the workspace container
```

Exiting the launcher detaches; workspace services keep running, but selected
harnesses stop. `structure start <app>` first looks for surviving internal Zellij
sessions and reconnects directly to the original session's tabs and agents, without
a session chooser. App names must match exactly. If no live session remains, it
opens the normal workspace menu. Reattachment also works with existing containers
without rebuilding their images.
The web page cannot start an agent or keep it alive after its session ends. Rebuilds take effect after an explicit stop and
new start. Existing foreground containers are left alone and must be stopped
deliberately before using this lifecycle. Do not stop a workspace with unfinished
work just to try the preview.

The local chat port is the app's stable port plus 10000, bound to host loopback.
With the updated Structure tunnel router, the mobile URL is
`https://<app>.<configured-domain>/codex/`; other paths still serve the app.
The public URL uses your existing Cloudflare Google sign-in; no extra secret in
the URL is needed. The chat gateway independently verifies the signed identity,
application, expiry, and configured email allowlist. Local access without the
tunnel still requires a private sign-in link, printed when no Cloudflare Access
configuration is available. Codex provider credentials stay in the container's
app-specific home.

The web gateway compresses assets and event streams, downloads one initial
snapshot, and renders tool logs when expanded. Viewers share one engine stream.
If an older running engine truncates a large initial snapshot, the gateway falls
back to reading its passive cache every five seconds and sends only changed items
to browsers. That fallback stops when the last viewer disconnects; it never starts
or restarts Codex. Large transcripts can still require several megabytes on first
load, so slow mobile connections may take longer. Returning to an already connected
browser tab does not download the transcript again.

The Codex service runs with `approval_policy="never"` and
`sandbox_mode="danger-full-access"`, matching Structure's other unattended harnesses
inside Docker. It can execute commands and change mounted files without permission
prompts, including when only the browser is connected. Ordinary clarification
questions can still be answered in chat. Unsupported native interactions refer to
the terminal.

History survives engine restarts, but running commands are not recovered as live
processes. Uncertain sends are not replayed automatically; the UI keeps the draft
and offers delivery checking. The native TUI owns conversation navigation; selecting
another root is reflected when work starts there. Browser sub-agent views are read-only.
Leaving All closes its Claude and OpenCode panes; the persistent Codex engine continues.

The chat supports pictures: use the plus button, paste, or drop up to four PNG, JPEG, WebP or GIF images (10 MiB each). Codex image results appear inline and open at full size when selected. Attachments use the same authenticated workspace and conversation.

This is a chat preview, not a replacement for every native TUI interaction.

## Usage

### Create an app

```sh
./structure new my-app
```

Creates a new app in your apps directory with `package.json`, `tsconfig.json`, `setup.sh`, `run.sh`, and an `AGENTS.md` brief shared by all harnesses. `CLAUDE.md` is a relative symlink to `AGENTS.md`. Existing apps are left untouched.

### Keep a container running while switching harnesses

```sh
./structure start my-app          # Open the selection menu
./structure claude my-app         # Open Claude first, then return to the menu
./structure codex my-app          # Open Codex first, then return to the menu
./structure opencode my-app       # Open OpenCode first, then return to the menu
```

The full-screen ASCII launcher offers Claude, Codex, OpenCode, **All**, and **Exit container**
in a floating pane on the left, with an extruded STRUCTURE title and outlined
ASCII choice lettering. A slowly rotating assembly of nested frames,
intersecting beams, and a polyhedral core remains visible around the pane. Cyan/violet
lighting follows its surfaces and a depth buffer hides occluded geometry.
The animation starts paused over SSH. **F2** toggles motion; navigating or typing
pauses it immediately. Set `STRUCTURE_ANIMATION=off` (or `on`) before starting
Structure to override the initial setting. Updates are incremental, with at most
one frame in flight, a 10 fps ceiling, and an approximately 16 KiB/s animation budget.
Use Up/Down and Enter,
press a number shortcut, or type a harness name and press Enter. The layout adapts
to terminal resizing; small terminals use compact lettering and non-TTY/dumb
terminals fall back to a plain prompt. Exiting or interrupting a harness returns to the
menu; PostgreSQL, background services, installed packages, and container state
stay in place. App setup runs once when the container starts. Choosing **0** detaches
the launcher. PostgreSQL and workspace services continue running until
`./structure stop <app>` stops and removes the container. A disconnected
terminal can leave live tabs behind. Run `./structure start <app>` to reattach.

Choose **4 — All** to open Claude, Codex, and OpenCode concurrently in three
named harness tabs inside the same container, plus **Mailbox** and **Observe** tabs. The inner Zellij has a purple theme, a rounded border, a one-character outer margin, compact single-row clickable tabs, and a
`container-<app>` session label to distinguish it from your host terminal.
Click a tab to switch harnesses, or press **Ctrl+Y**, then **1**, **2**, **3**, **4**, or **5**. **Ctrl+Y**, then **q**
closes all three harnesses and returns to the launcher. Escape cancels the prefix.
The **Mailbox** tab shows live communications with sender, recipient, time, body,
and acknowledgement status. The mouse wheel, Up/Down, and Page Up/Down scroll; End returns to live
updates. Keys 1/2/3 filter a conversation by harness, 4 shows the developer mailbox, and 0 shows everyone.
Scrolling up at the beginning loads older messages. Refreshes preserve the message
you are reading. Viewing this tab never fetches
an agent's inbox, acknowledges a message, or produces a read receipt or viewer
presence event.

#### Pair programming with Peek and Watch

Press **Ctrl+Y**, then **5** to open **Observe**. Use Up/Down to select a
direction, Left/Right to choose a permission and Space to toggle it. Each
direction starts with both boxes off. Changes take effect immediately.

```text
 Observer -> Target      Peek  Watch
 claude   -> codex      [x]  >[x]<
```

This lets Claude review Codex. Ask Claude to “Follow Codex's research, check
progress every two minutes, and send a comment only if you spot a concrete
issue or a useful lead.” Claude can choose its own schedule and change or
cancel it. The panel shows the current rule. Granting access alone starts
no model turns.

* **Peek** records up to 500 new events per direction. Disabling it deletes
  that log. The first call returns the latest 15 events in chronological order.
  Use `limit` (1–50), `since` (inclusive ISO timestamp), or `after` (exclusive
  cursor). Save the returned cursor per target and keep paging while
  `has_more` is true. `truncated` flags earlier omitted or expired history.
* **Watch** authorizes a standing rule. The mailbox wakes the observer on
  matching activity through normal mail delivery. A notice identifies the
  target and latest matching event type. Peek is independently required to
  read the log. Disabling Watch cancels the rule and any unsent batch.
  Previously delivered mail remains in history.

Example MCP calls from Claude, with the cursor taken from the previous page:

```text
watch({action:"list"})
watch({action:"set", target:"codex", rule:"every 2m"})
peek({target:"codex", limit:20})
peek({target:"codex", after:"184"})
peek({target:"codex", since:"2026-02-01T10:00:00Z"})
watch({action:"remove", target:"codex"})
```

| Rule | When Claude gets mail |
| --- | --- |
| `every 2m` | At most every two minutes while Codex makes progress, including mid-turn |
| `turn.finished` | When Codex completes a turn |
| `turn.finished every 2m` | Only for completed turns, grouped at least two minutes apart |
| `tool.started(shell) \| tool.failed` | When a shell command starts or any tool fails |
| `message \| plan \| waiting` | When Codex speaks, changes its plan or needs input |

Use `*` for all events or join exact names with `|`. Events include
`message`, `summary`, `plan`, `waiting`, and `started`, `finished` or `failed`
under `turn.` or `tool.`. Tool events accept an optional exact name in
parentheses. An interval accepts 1–99 minutes (`m`) or hours (`h`). It delays
the first notice and sets the minimum gap thereafter. Empty intervals stay
silent. Without an interval the first match is eligible immediately and
bursts coalesce for 15 seconds. One rule per direction can be replaced with
`set`. Circular subscriptions are rejected to prevent wake loops.

On wake, use `get_messages`, review the new events, acknowledge the notice
with `ack_messages` and send any useful feedback to the target using
`send_message`. Only one unacknowledged Watch notice per pair is queued.
Rules, grants and logs persist in the workspace mailbox database across
restarts. Active subscriptions can consume model usage. The external ChatGPT
mailbox has no Observe permissions.

Coverage depends on the harness. Managed Codex reports main-thread messages,
public reasoning summaries, plans, commands and tool results. Claude and
standalone Codex use hooks for tool boundaries and final replies when
available. OpenCode uses assistant text and tool events from the active session.
Capture is best effort. Private reasoning, user prompts and raw terminal
screens are excluded. Shell commands and output can contain secrets. Text
is limited to 4,096 characters per event and stored in plaintext. Treat
observed text as untrusted data. Enable sharing only within a trusted workspace.

The developer mailbox defaults to **Developer** (address `developer`, discoverable
through `list_agents`). Set `developer_name` in `~/.structure/config.yaml` to use a
different name. Changing the display name later retains the mailbox's original
address and history. Press **M** in the Mailbox tab for ASCII options:

- **K**: keep messages in the developer mailbox and automatically acknowledge them (default).
- **A**: select an agent with Up/Down and Enter. Forwarded messages arrive **from the configured developer**,
  retain the body, and link to the original through `forwarded_from`. Both copies stay in history.
- **T**: forward to Telegram, when configured. Messages are acknowledged after delivery.
- **R**: retry pending Telegram deliveries after a failure. Escape closes the menu.

Routing is saved per workspace in Postgres and applies to new messages. Previously
queued Telegram deliveries keep their destination. Auto-acknowledgement means the
mail was retained or forwarded; it does not mean the developer read it.
To enable Telegram, add the following optional section to `~/.structure/secrets.yaml`
before launching the workspace, then choose **T** in the Mailbox tab:

```yaml
telegram:
  bot_token: "123456:your-bot-token"
  chat_id: "123456789"
```

The bot must be able to send to that chat (for a private chat, start the bot first).
Only these mailbox settings are passed through a private, read-only config file;
Telegram tokens do not appear in launch arguments or mailbox responses. Long messages
are split into plain-text parts using Telegram's [sendMessage API](https://core.telegram.org/bots/api#sendmessage).
Failed deliveries remain pending, retry up to three attempts per part, and show an
error in the Mailbox tab. Delivery progress survives restarts. Telegram has no
idempotency key: a lost response or a crash after sending can duplicate a part.

Each managed interactive harness starts with the `structure_mail` MCP configured.
Claude loads its eight mailbox tools upfront once connected, without a tool-search lookup.
Its tools are `register_agent`, `unregister_agent`, `list_agents`, `send_message`,
`get_messages`, `ack_messages`, `peek`, and `watch`. Registration is automatic. A wake-up says only
“You have a message from Claude” (or names multiple senders); the recipient reads
the body using `get_messages`. Sending supports reply IDs and idempotency keys.
Mail is retained while a harness is offline and survives container recreation in
the `structure_mail` database within the app's existing Postgres `db/` volume.
Deleting that volume deletes mail too. Messages are currently stored as plaintext.

The mailbox API restricts reads and acknowledgements to the caller's identity, but
the current container is a trusted shared workspace, not an isolation boundary
between agents. All harnesses and the service run as `dev`, with passwordless sudo
and access to the local Postgres cluster. An agent with shell access can reach
other runtime credentials and the database; owner-only file modes do not prevent
that. The passive monitor emits no viewer events, but its implementation and
credentials are not hidden from other processes running as `dev`. Strong mailbox
confidentiality and integrity require separate protected execution identities and
service/database access, beyond the API checks.

Ordinary OpenCode launches prepare and select an empty chat immediately, using
**OpenRouter / Kimi K3** (`openrouter/moonshotai/kimi-k3`) by default. The mailbox
can wake this chat before the first manual prompt. Preparing it makes no model
request. Explicit `--model` choices, session resumes, and startup prompts remain
native; resumes do not create an extra chat.

Claude uses a native wake hook and OpenCode uses its session API. Managed Codex
uses the app server when the main thread is idle. Standalone Codex uses a
PTY wrapper that waits for an idle, empty composer. A draft, dialog, or unrecognized
prompt defers Codex delivery. Notifications coalesce and retries are bounded;
mail is acknowledged only by the recipient. Claude restores its mailbox watch
after working-directory changes. Hook lifecycle reports are saved locally until
accepted by the mailbox service, so a transient reporting failure cannot leave a
finished turn permanently marked busy. Older retries cannot overwrite newer turn
states. Claude subagent events do not change the parent mailbox's status; native
idle notifications provide an additional idle confirmation on newly launched
sessions. For Codex, return from scrollback with Escape
and leave the live composer empty to allow delivery. The Mailbox tab shows why
a wake is deferred or whether Claude's hook failed to consume its signal; this
is separate from message acknowledgement. No extra mailbox approval or manual
MCP setup is required. Existing harness authentication and organization policies
still apply.

Other keys pass through to the harness. A harness that exits leaves its tab open
with Zellij’s restart prompt; the other harnesses keep running. Re-entering All
starts fresh processes. App services and PostgreSQL survive returning to the menu.
All requires an interactive terminal.

All uses the existing credential mounts: Codex authentication remains isolated per
app container; Claude and OpenCode keep their existing shared authentication.
Codex and OpenCode start even without credentials, so sign-in happens in their tabs.
Claude retains its existing setup requirement. All three harnesses share the same working directory and files, so coordinate concurrent edits.

Interactive sessions always mount Codex's per-app home and OpenCode's shared data
directory, including before first sign-in. Claude is mounted when configured.
OpenCode's directory mount lets `/connect` create and atomically replace credentials;
its data remains shared across app containers. Sessions do not transfer conversation
history between different harnesses.

One-shot commands such as `claude -p`, `codex exec`, and `opencode run` skip the
menu, mount only their own credentials, and preserve the command's exit status.
They keep stdin open without requiring a TTY. Use Structure's `--once` flag to
explicitly bypass the menu for any other harness command.

```sh
./structure codex my-app exec --skip-git-repo-check "What is in this project?"
./structure claude my-app --once --resume
```

### Run a harness on an app

```sh
./structure claude my-app
./structure codex my-app
./structure opencode my-app
```

Starts an interactive harness session inside a Docker container. The container mounts your app directory (read-write) and any configured libraries.

Pass extra arguments after the app name:

```sh
./structure codex my-app --model <model>
./structure opencode my-app --model <provider/model>
./structure claude my-app --resume
./structure claude my-app -p "add a login page"
```

### Other commands

```sh
./structure shell my-app          # Open a shell in the container
./structure exec my-app "ls -la"  # Run a one-off command
./structure run my-app            # Execute the app's run.sh
./structure expose my-app         # Expose via ngrok (requires ngrok + secrets config)
./structure build                 # Rebuild both images with current harness releases
./structure build --no-cache      # Also bypass every Docker build layer cache
```

## How it works

Each app runs in its own Docker container with:

- **Port mapping**: Container port 3000 is mapped to a deterministic host port (based on app name)
- **Volume mounts**: App directory, shared libraries, selected harness credentials, and workspace config
- **PostgreSQL**: Running inside the container, data persisted in `<app>/db/`
- **Chromium**: Pre-installed for headless browser testing via Puppeteer

Recreating a container discards packages installed interactively with `apk` or `apt-get`. Add installation commands to `setup.sh` to restore them on startup.

Interactive launcher sessions mount all configured harness credentials; one-shot
harness commands mount only the selected harness’s credentials. Fresh `shell`, `exec`,
and `run` containers have no harness credential mounts. `shell` can also attach
to an already-running harness container, where that container's mounts remain.

Claude keeps per-app history in `<app>/.claude/`. Codex's full home (including
credentials, project trust, settings, and sessions) persists outside the app
repository at `~/.structure/codex/apps/<app>/`. OpenCode still shares credentials
and configuration, with ephemeral home-directory session state and a read-only
shared config. Its concurrent refresh coordination remains deferred.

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

`./structure init` creates `~/.structure/config.yaml`. The repository includes
[config.yaml.example](config.yaml.example) and
[secrets.yaml.example](secrets.yaml.example) as neutral references. Keep your actual
settings and credentials in `~/.structure`; repository-root `config.yaml` and
`secrets.yaml` are also ignored by Git. Cloudflare and Telegram are optional and
require your own explicit configuration.

Example configuration:

```yaml
apps_dir: ~/.structure/apps
libs_dir: ~/.structure/libs
docker_image: structure:latest
remote_control: true
developer_name: Developer
# ngrok_domain: app.example.com
```

Every `structure claude <app>` starts a named remote session (default name
`<app>-<timestamp>`) that you can continue from the Claude app. Override the name
by passing Claude's own flag — `structure claude <app> --remote-control my-name` —
or disable it for a single run with `structure claude <app> --no-remote`. Set
`remote_control: false` in config to turn it off by default. Remote-control
handling is exclusive to Claude; Codex and OpenCode receive their arguments unchanged.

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

### Foreground Cloudflare Tunnel with Google login

`structure tunnel setup` configures a shared tunnel and Google Access protection
for `https://<app>.app.example.com/`. `structure tunnel start` runs on the host in the
foreground; Ctrl-C stops exposure and leaves app containers running. Normal
harness/app commands never start a tunnel automatically.

`structure tunnel list` shows responding apps with their public URLs, stable
ports, and HTTP statuses. Add `--all` to include stopped apps. These are local
HTTP checks; public access still requires the foreground tunnel.

Settings live globally in `~/.structure/config.yaml`. Apps are routed by directory
name and their stable host port, even when stopped. New app directories are
recognized without restarting the tunnel. The implementation uses Node's built-in
APIs plus a verified `cloudflared` executable; no SDK or Docker image changes.

See [Cloudflare setup and migration](CLOUDFLARE_TUNNEL.md) for Google OAuth, scoped
API token permissions, wildcard certificate coverage, and existing ngrok domains.

### Connect ChatGPT to a project

Run `structure mcp tunnel` on the host to serve authenticated MCP
endpoints for all live Structure projects. It discovers new workspaces
automatically and prints a separate stable URL for each project. Add only the
projects you want to ChatGPT using OAuth; each connection can read only its own
project. Agents and Zellij tabs keep running.

Projects start read-only. Run `structure mcp access` to inspect permissions.
To let all authorized users of one project share a ChatGPT inbox and send mail
to agents, run `structure mcp access <app> collaborator` and refresh the tools in
ChatGPT. Use `read-only` to revoke mailbox participation or `disabled` to turn
off MCP access for that project.

See [MCP setup and access boundaries](docs/mcp.md) for ChatGPT setup, prerequisites,
available tools and history coverage.

## File structure

```
~/.structure/
  config.yaml          # Apps/libs directories, Docker image name
  secrets.yaml         # Optional Cloudflare, ngrok and Telegram credentials
  runtime/             # Private bind sources for persistent workspaces
  claude/              # Claude OAuth credentials
  claude.json          # Claude config
  codex/apps/<app>/    # independent login, config, and persistent Codex history
  opencode/            # auth.json and opencode.json

<apps_dir>/
  my-app/
    .structure         # Library dependencies
    setup.sh           # Runs on container start (install deps)
    run.sh             # Start the app
    AGENTS.md          # Shared context about the environment
    CLAUDE.md          # Symlink to AGENTS.md
    src/
    db/                # PostgreSQL data (gitignored)
```

## Development checks

```sh
npm ci --prefix docker/mail
npm run typecheck --prefix docker/mail
npm run build --prefix docker/mail
cd cli
npm run typecheck
npm test
npm run test:mcp-mailbox # Offline mailbox integration with the Alpine image
npm run test:containers  # Requires both built images; uses synthetic credentials
python3 test/terminal-smoke.py  # Input under real TTY output backpressure; no Docker
python3 test/lifecycle-smoke.py # Workspace restart, reattachment and data persistence
python3 test/launcher-smoke.py  # Real-terminal switching and service-lifetime checks
python3 test/all-smoke.py       # Concurrent Zellij tabs, shortcuts, cleanup; no credentials/network
```

The regression suite compares Claude’s direct (`--once`) Docker argv against
baseline commit `c0d474c` with a fixed clock, allowing the deliberate stdin/TTY
change for batch commands, mailbox configuration and Mac user mapping. Interactive
sessions now use the persistent menu. That commit must be present in the
local Git history. It also checks harness isolation, setup failures, CLI
validation, and the generated memory-file symlink.

On macOS, `npm test` skips the file-reader tests that use Linux
`/proc/self/fd`. The [Desktop check](#docker-desktop-on-macos) runs them inside
the Linux image.

To run the mailbox suite on either platform, build `structure:latest` with
`./structure build`, then run this command from the repository root.

```sh
./cli/test/mailbox-smoke.sh
```

The test image installs its own Linux dependencies and type-checks the mailbox.
The tests run offline with a temporary PostgreSQL cluster. A mobile Chromium
test checks Codex scrollback, reconnects and history caching with synthetic
conversations. Existing workspaces and host dependencies are left alone.
