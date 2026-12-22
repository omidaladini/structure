# Connect a Structure project to ChatGPT

Run this from the Structure installation on the host:

```sh
structure mcp tunnel
```

The command discovers running persistent Structure workspaces, creates a separate
Cloudflare Access application for each, and prints their MCP URLs. It watches for
new workspaces every five seconds. Agents, mailbox services and Zellij tabs keep
running. Stopping a project makes its read tools unavailable; restarting it keeps
the same URL and Cloudflare application. Ctrl-C stops the foreground tunnel only.
This command also serves the ordinary app and `/codex/` URLs.

Only one tunnel command can run per Structure home. If `structure tunnel start`
is already running, press Ctrl-C **in that tunnel terminal**, then run
`structure mcp tunnel`. Do not exit the workspace's Zellij session or stop its
container. The command refuses to take over an existing connector automatically.
New MCP routes briefly reconnect cloudflared; the local router and agents stay up.

## First-time prerequisites

Use the existing global `cloudflare` configuration described in
[the tunnel setup guide](../CLOUDFLARE_TUNNEL.md): domain, zone, Google identity provider,
allowed email addresses, API token, and a wildcard edge certificate. If there is
no saved tunnel state, `mcp tunnel` runs tunnel setup itself. It does not purchase
certificates or create an identity provider. Existing installations reuse their
saved tunnel and DNS configuration.

Cloudflare Managed OAuth must be available for the account. Structure enables it
on each project application, including dynamic client registration with only
ChatGPT callback URLs allowed. Google sign-in and the configured email allowlist
remain required. Access tokens last 15 minutes; the OAuth grant lasts up to two
weeks, after which sign-in may be needed again. No separate OAuth service or
client secret copying is needed.

## Connect in ChatGPT

For each project you want ChatGPT to read:

1. Open ChatGPT Plugins, select **+**, then **Add custom MCP server**.
2. Give it a project-specific name, such as `Structure sample`.
3. Paste the printed URL, for example
   `https://sample-mcp.app.example.com/mcp`.
4. Choose OAuth with dynamic client registration (DCR), create/install the
   connection, and sign in using an allowlisted Google account.
5. Select that connection with `@` in the chat where you want to use it.

You do this once per project, not once per terminal, agent or project restart.
ChatGPT account/workspace permissions must allow custom MCP connections. OpenAI's
documented setup uses the ChatGPT interface; Structure does not call an
undocumented connection-creation API.

Every connection is restricted to its own project. A tool cannot accept a different
project name or list other workspaces. This is a project access boundary, not a
server-enforced restriction to one specific ChatGPT conversation: the same
connection can be selected in multiple chats. Starting the tunnel makes endpoints
available for all live projects, but does not install all of them in ChatGPT.

## Optional mailbox collaboration

Every project starts in `read-only` mode. On the host, list projects and enable
mail for one running workspace, replacing `sample` with its project name.

```sh
structure mcp access
structure mcp access sample collaborator
```

Refresh the connection's tools in ChatGPT. The same OAuth connection and URL
continue to work. A tunnel running this version reads permissions on each request.
For example, ask ChatGPT to list agents, send Codex a review request and check
the inbox later. Local agents can send mail to `chatgpt` using their normal tools.

**The ChatGPT inbox is shared per project.** Every user and chat authorized for
this project's endpoint can send as `chatgpt`, read the same inbox and mark its
messages read. Sending can wake a working agent or trigger the developer's
configured forwarding, including Telegram. Use collaborator mode only when the
whole project allowlist should have these permissions.

| Additional tool | Behavior |
| --- | --- |
| `list_agents` | List addresses, status and pending counts. ChatGPT appears as `on-demand`. |
| `send_message` | Supply `recipient`, `body` (up to 16 KiB) and `idempotency_key`. |
| `get_messages` | Fetch unread messages oldest first. Pass `next` as `after` for another page. Default 5, maximum 10. |
| `reply_message` | Supply an incoming `message_id`, `body` and `idempotency_key`. The daemon resolves the original sender. |
| `ack_messages` | Mark fetched inbox messages read by passing their `ids`. History remains available in `get_mailbox`. |

Use a unique key for each send or reply. If delivery is uncertain, repeat the
same request with the same key. Changing the content under that key is rejected.
A queued message can outlive the receiving process. Incoming mail cannot wake
an idle ChatGPT chat. If you expect a reply, set a timer when available to
come back and check `get_messages`. Start without `after` to see all unread mail.

To inspect, downgrade or disable one project's MCP endpoint, use the following
commands. These changes work even when its container is offline.

```sh
structure mcp access sample
structure mcp access sample read-only
structure mcp access sample disabled
```

Read-only removes the five collaboration tools. It still permits reading project
mailbox history. Disabled rejects all project MCP requests, including discovery
by clients. It retains the Cloudflare application and does not stop the browser
app, agents or tunnel. Neither change deletes stored messages or cancels sends
already accepted. Refresh clients to update their displayed tools.

### Upgrading an existing installation

Update the CLI and restart the foreground tunnel once to load the new server.
For collaboration, build the new runtime with `structure build` and use a
workspace created from the updated image. Existing containers retain their old
runtime even after a restart. Plan any recreation around active work and preserve
the workspace's persistent data. Enabling collaboration checks the bridge before
saving the grant. Read-only endpoints continue to support older workspaces.

## Default tools

| Tool | What it returns |
| --- | --- |
| `get_workspace_status` | Agent names, harnesses, current status and pending mail counts |
| `get_mailbox` | Retained project mailbox messages, newest first; `next_before` pages backwards |
| `get_conversation` | Recent visible turns of the active Codex root or a listed child thread |
| `get_activity` | Recent Codex execution activity and timing |
| `list_tree` | Paginated relative paths, types, byte sizes and modification times |
| `read_file` | Numbered text lines, inclusive ranges and log tails |
| `search_files` | Literal or regex matches with filenames, line numbers and optional context |
| `git_diff` | Paginated text patches, working changes, untracked files and commit comparisons |
| `git_log` | Paginated first-parent history with commit hashes and messages |

Reads do not acknowledge messages, send mail, execute commands requested by the
client, or control agents. File tools only read the selected project workspace; there are no arbitrary RPC or shell tools.
Results are bounded and may shorten long text. Conversation data is the engine's
current cache, not a complete historical export; older unloaded turns and
transcripts from other harnesses are unavailable. Internal reasoning, approval
request payloads and raw execution output are excluded. Mailbox history includes
messages retained from earlier sessions of the same project.

These tools read on demand. They do not push updates into an idle ChatGPT chat.
Project messages and visible conversations may contain sensitive project content;
connecting the project grants access to that content.

## Files, search and review checkpoints

All paths are relative to the selected project workspace. Nested repositories are
included in tree and search results. For Git tools, set `repo_path` to the nested
repository directory. Returned filenames remain relative to the project root.
`glob` matches project-relative paths; for example, `**/*.ts` selects TypeScript
files. Search includes hidden files unless an exclusion applies.

Examples of tool arguments:

```json
{"path":"src","depth":3,"glob":"**/*.ts","page_size":30}
```

```json
{"requests":[{"path":"src","depth":2},{"path":"tests","depth":2}]}
```

```json
{"path":"src/main.ts","start_line":40,"end_line":100}
```

```json
{"path":"logs/service.txt","tail_lines":80}
```

```json
{"query":"TODO|FIXME","path":"src","glob":"**/*.ts","regex":true,"context_lines":2}
```

`requests` is supported by `list_tree` for up to five queries, each with its own
result, cursor or error. This uses one normal MCP `tools/call` request; HTTP
JSON-RPC batch arrays are not accepted. Clients can also issue separate tool calls.

Follow `next_cursor` by repeating the same tool arguments and adding `cursor`.
Treat cursors as opaque. Changed files or query parameters invalidate cursors.
`truncated`, `truncation_reasons`, and per-line/patch flags distinguish another
page from a size, depth, time, or content limit. A null cursor does not imply a
complete scan when other limit indicators are present. Directory trees retain
ancestor directories when a glob filters their files.

`read_file` uses one-based inclusive line numbers. `tail_lines` cannot be combined
with `start_line` or `end_line`. Files must be UTF-8 text: binary bytes, invalid
UTF-8, symlinks, hardlinks and nonregular files are rejected. The whole file is
checked before a partial read is returned. Reads and tails support files up to
64 MiB; lines longer than 4,000 characters are explicitly shortened. Search scans
files up to 2 MiB each, at most 16 MiB per page, and reports skipped files. Regex
syntax is JavaScript Unicode RegExp, evaluated inside a worker with a hard timeout.
Trees and search have a 20,000-entry scan limit; narrow `path` when reached.

Current `.gitignore` and optional `.mcpignore` rules apply at every directory
level, including to tracked files. Ignored directories are not traversed. Git's
external/global ignore configuration is not read. Standard credential paths
(such as `.env*`, `.ssh`, `.aws`, `.npmrc`, private-key files, and conventional
secrets/credentials configuration filenames) and `.git` metadata are additionally
blocked. These filename rules are not a general secret-content detector: add
project-specific sensitive files to `.gitignore` or `.mcpignore`.

To inspect changes since a previous review:

1. Call `git_log` and save its `head` hash.
2. Later, call `git_diff` with that hash as `base`. Omitting `target` compares it
   with the current working tree, including committed, staged, unstaged and
   untracked changes that pass the exclusion rules. A commit checkpoint does not
   snapshot uncommitted changes that already existed during the earlier inspection.
3. Set `target` to another commit/ref for a commit-to-commit comparison. Use
   `git_log` with `since` set to the saved hash to inspect intervening first-parent
   commits. `since_reached` indicates whether that checkpoint was reached.

Git diff filtering uses today's ignore rules and the rules in the compared
commits, so removing an ignore rule does not reveal previously excluded contents.
Binary/oversized blobs are identified without returning their contents. Blob reads
are limited to 2 MiB. Packed Git storage has a separate 512 MiB total read
budget per operation; this does not increase file-content limits. Long patches continue on the next page; a patch fragment
includes its starting line number. Git tools read repository objects directly,
using a confined read-only filesystem; they never execute Git hooks, filters,
external diff tools, aliases or shell commands. Repository metadata must remain
inside this project. Linked worktree history is not currently supported; select
the primary repository within the project instead. Nested normal repositories and
internal submodule metadata are supported.

Every file operation runs in a separate worker inside the existing workspace,
with a 12-second deadline and a 192 MiB JavaScript heap limit. No container rebuild
is required. Refresh the connection's tools in ChatGPT after loading a new MCP
server version; the existing project OAuth connection remains valid.

## Authentication and local state

Each exact project hostname has a separate Access application and audience.
Cloudflared checks that audience, and the origin independently verifies the signed
Access assertion's issuer, audience, expiry and allowlisted email before accepting
any MCP operation, including initialization and tool discovery. A browser-app
assertion or another project's assertion cannot authorize a project MCP request.

The host uses the mailbox monitor and Codex engine sockets for observations.
Collaboration uses a separate, fixed bridge invoked with `docker exec -i`. It
reads JSON from stdin and authenticates to the Unix socket using a dedicated
container-local credential. The daemon fixes the caller identity and limits it
to mailbox operations. No extra network listener or heartbeat is required. It verifies the container's runtime label and project
bind mount, then uses its immutable container ID. Monitor credentials stay inside
the container. The gateway listens only on loopback.

Operator decisions are stored separately under `~/.structure/tunnel/access/`
so workspace discovery cannot overwrite them. Grants are bound to the project's
Access audience. If that audience changes, select a mode again.
Application IDs, audiences and email allowlists are stored with mode 600 in
`~/.structure/tunnel/mcp.json`. Existing tunnel credentials and the API token keep
their existing private locations. None belongs in the source repository.
Project names must be lowercase DNS labels of at most 59 characters; the
`<project>-mcp` hostname is reserved. A conflicting project directory or unmanaged
Cloudflare Access application is rejected rather than overwritten.

An existing project's Cloudflare application is retained while it is offline to
preserve its ChatGPT connection. To stop all remote access, stop the foreground
tunnel. To remove a ChatGPT connection, disconnect it in ChatGPT. Changing the
configured email allowlist requires reconciling existing project policies and the
private MCP registry; mismatched allowlists stop startup rather than silently
expanding access.

## Verification

```sh
npm --prefix cli run typecheck
npm --prefix cli test
# Optional offline Docker integration test with the local structure:latest image
npm --prefix docker/mail run build
npm --prefix cli run test:mcp-mailbox
```

Tests exercise signed tokens with different project audiences, rejected origins
and malformed requests, strict read-only tool schemas, disabled endpoints,
automatic discovery and stable URLs, connector reload/shutdown, nested ignore rules,
symlink/traversal denial, binary rejection, file pagination, nested repository
review, inert Git configuration, and worker deadlines. A real ChatGPT
OAuth sign-in is still required when installing the connection; local protocol
checks do not prove that account-specific OAuth flow.

References: [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server),
[ChatGPT authentication](https://developers.openai.com/plugins/build/auth),
[Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
