# Structure mail checks

Run `npm ci`, `npm run typecheck`, and `npm run build` here for local development.
The service is built into both images by `./structure build`.

`test/store.test.ts` needs a disposable local PostgreSQL cluster. It exercises the real daemon and MCP stdio bridge, identity fencing, restart persistence, idempotent sends, fetch/ack authorization, wake gating/retries, and read-only monitoring. `test/config.test.ts` checks overlay preservation; `test/gate.test.ts` checks terminal readiness.

To run without installing development dependencies into the runtime images, bundle the tests with esbuild (`--bundle --packages=external --platform=node --format=esm --out-extension:.js=.mjs`) and mount the output at `/usr/local/lib/structure/mail/test-dist`. Run `node --test test-dist/*.mjs` with that mail directory as the working directory in a disposable image using its normal entrypoint. Do not mount production database or credential directories.

`python3 docker/mail/test/mail-smoke.py codex claude` (from the repository root) starts real harness TUIs against a local synthetic model, using disposable containers and fake accounts. It checks repeated sender-only wakes, body exclusion, and an unsent Codex draft. `MAIL_TEST_IMAGE=structure:debian` selects Debian. OpenCode's standard first-run dependency bootstrap needs network: use `MAIL_PROBE_NETWORK=1 python3 docker/mail/test/mail-smoke.py opencode`. Its model still points to localhost with a synthetic key; no production credentials are used.

`native-probe.py` preserves the initial capability experiment. Codex queue does not wake its existing TUI in that experiment, which is why production uses the PTY adapter. It is not a passing acceptance test.

The existing `cli/test/all-smoke.py`, `launcher-smoke.py`, and `terminal-smoke.py` cover four-tab Zellij startup/navigation, launcher transitions, and terminal backpressure.

Use `MAIL_PROBE_CWD_CHANGE=1 python3 docker/mail/test/mail-smoke.py claude codex`
to exercise Claude's watch after a real Bash directory change. The Codex probe
clears an unsent draft and presses Escape before checking delivery; the input-gate
test also verifies that Escape cannot bypass a visible draft or scrollback view.

`python3 docker/mail/test/monitor-smoke.py` runs the real monitor in a local PTY
against a synthetic Unix-socket service. It checks wheel/click parsing, Page Up
during a delayed refresh, older-history loading, navigation while requests are
pending, and read-only RPC use. `test/monitor.test.ts` covers fragmented mouse
reports and stable history anchors. The Zellij All smoke test seeds disposable
mail, checks wheel/keyboard pagination, and restarts only the monitor while
verifying that harness processes survive. Set `MAIL_TEST_DIST` to an absolute
local `dist` path to test a monitor build without rebuilding Docker images.

The following command exercises a failed Stop-state RPC,
recovery, a working-directory change, and repeated delivery after a long idle.

```sh
MAIL_PROBE_STOP_FAILURE=1 MAIL_PROBE_CWD_CHANGE=1 MAIL_PROBE_IDLE_SECONDS=70 \
  python3 docker/mail/test/mail-smoke.py claude
```

The fault proxy runs only in the disposable probe container. The production
adapter is the only hook allowed to generate wake notices in this test. Test peers
reconnect after idle lease expiry so a failed send cannot masquerade as a missed
wake. `MAIL_PROBE_DIST` selects a compiled adapter directory for before/after
regressions; `MAIL_TEST_IMAGE` selects the exact harness image under test.

Lifecycle reports are atomically queued as `state-event-*.json` beside each run's
context. The daemon replays them with an ordering check and removes them after
acceptance. `lifecycle-events.jsonl` (128 KiB plus one rotated file) records event
names, state/order, and reporting failures, without prompts, message bodies, or
authentication tokens. Inspect it alongside the database state and signal markers
when diagnosing missed wakes; a consumed signal alone does not prove message receipt.

## Notifications during active work

Claude and Codex use `PostToolUse` additional context; Claude also checks
`PostToolUseFailure`. OpenCode's owning-session `tool.execute.after` plugin appends
a separated sender-only notice to the tool output. The model can receive mail
notifications on its next continuation after a supported tool boundary, without
waiting for the whole turn to finish. An in-flight model request or tool/batch is
not interrupted. The notification does not guarantee the model will fetch mail.

The private `tool_notice` operation permits busy/idle recipients and shares a
transactional row lock and retry budget with idle wakes. It bypasses the 400ms
idle coalescing delay for fresh mail, coalesces parallel completions, defers during
dialogs, and never fetches or acknowledges messages. New arrivals rearm delivery;
unacknowledged mail gets at most three notices per generation, at least 60 seconds
apart. A hook crash after reserving a notice may delay its retry by 60 seconds.
Checks time out after one second without losing the original tool result.

Run actual TUI/tool/MCP active-turn probes with:

```sh
MAIL_PROBE_BOUNDARY=1 python3 docker/mail/test/mail-smoke.py codex claude
MAIL_PROBE_BOUNDARY=1 MAIL_PROBE_NETWORK=1 python3 docker/mail/test/mail-smoke.py opencode
```

These drive two shell calls (success and nonzero exit), each queuing synthetic
mail while the recipient is working. The local model requires a notice on the
next inference, retrieves and acknowledges through the real MCP, then continues
the same turn. All containers are disposable, CPU/memory limited, and use only
synthetic credentials. `MAIL_TEST_IMAGE=structure:debian` selects Debian.
Existing idle-wake probes run without `MAIL_PROBE_BOUNDARY`.

Running app containers are not upgraded by editing or building this code. Launch
from the updated image when existing work is finished to load the new hooks and
plugin; do not restart a busy workspace just to enable this feature.
