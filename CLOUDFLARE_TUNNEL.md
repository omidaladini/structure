# Foreground Cloudflare tunnels

Structure serves `https://<app>.app.example.com/` through one host-side Cloudflare
Tunnel, protected by Google login and an explicit email allowlist. Everything is
configured globally in `~/.structure`. No per-app config is needed.

Cloudflare is optional and has no default domain or allowed identity. The checked-in
[configuration example](config.yaml.example) and [secrets example](secrets.yaml.example)
contain placeholders; keep your real settings in `~/.structure/config.yaml` and
`~/.structure/secrets.yaml`. Setup and exposure require the explicit commands below.

```sh
structure tunnel setup    # Provision DNS/Access and install the connector
structure tunnel start    # Keep this terminal open; Ctrl-C stops exposure
structure tunnel list     # Show app URLs whose local servers respond
structure tunnel list --all # Include offline/timed-out apps
```

Other terminals run `structure start`, `claude`, `codex`, `opencode`, or `run`
normally. These commands never start a tunnel. Switching harnesses has no effect
on tunneling. Stopping the tunnel leaves app containers and their services alone.

`tunnel list` checks each known app's stable loopback port with an HTTP HEAD
request and prints its public URL, port, and HTTP status. Any HTTP response counts
as active, including redirects, 404, 405, or 500; this indicates a responding
server, not a healthy application. Checks time out after 1.5 seconds each and run
with bounded concurrency. The command can run while the foreground tunnel owns
its lock, and needs no API token. It does not verify public DNS, Google login, or
Cloudflare connectivity. `--all` also shows apps that are offline or timed out.

## 1. Connect Google to Cloudflare Access

1. Open Cloudflare Zero Trust and create a team. Note its domain, such as
   `my-team.cloudflareaccess.com`.
2. In [Google Cloud Console](https://console.cloud.google.com/), create a project.
   Configure Google Auth Platform's branding and consent screen. Use an External
   audience for a personal Gmail account. In Testing, add your account as a test
   user; for wider use, complete Google's publishing requirements.
3. Create a Web application OAuth client with these URLs:
   - JavaScript origin: `https://my-team.cloudflareaccess.com`
   - Redirect URI: `https://my-team.cloudflareaccess.com/cdn-cgi/access/callback`
4. In Cloudflare Zero Trust, go to **Integrations > Identity providers > Add >
   Google**. Enter the client ID and secret, save, and use **Test** to verify login.

The Google client secret belongs in Cloudflare, not in Structure. The CLI detects
the configured Google provider and team name. If the account has multiple Google
providers, set `identity_provider_id` in the global config below.

Reference: [Cloudflare's Google identity provider guide](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/).

## 2. Ensure the hostname has an edge certificate

The Cloudflare zone must have an **active certificate covering `*.app.example.com`**.
A standard Universal certificate for `example.com` does not cover that second level.
An Advanced certificate containing this wildcard, a suitable Custom certificate,
or an existing certificate with that coverage works. Setup checks coverage and
stops if it is missing; it does not purchase certificates.

An existing working ngrok URL alone does not prove that Cloudflare has this
certificate: ngrok may currently terminate TLS. Per-host certificates also do not
provide the wildcard coverage needed to accept new app names without provisioning.

Reference: [Cloudflare certificate coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/).

## 3. Create a scoped API token

Create a custom Cloudflare API token restricted to the relevant account and zone.
Use these dashboard permissions (the API documentation calls Edit “Write”):

| Scope | Permission | Access |
| --- | --- | --- |
| Account | Cloudflare Tunnel | Edit |
| Account | Access: Apps and Policies | Edit |
| Account | Access: Organizations, Identity Providers, and Groups | Read |
| Zone | Zone | Read |
| Zone | DNS | Edit |
| Zone | SSL and Certificates | Read |

Add this section to `~/.structure/secrets.yaml`, preserving existing ngrok settings:

```yaml
cloudflare:
  api_token: YOUR_SCOPED_TOKEN
```

Keep that file private (`chmod 600 ~/.structure/secrets.yaml`). Alternatively,
provide `CLOUDFLARE_API_TOKEN` through your existing secret-management workflow.
The token is used by setup and by start's protection checks. It is never passed to
the connector or app containers, or included in command arguments.

## 4. Add global configuration

Append to `~/.structure/config.yaml`:

```yaml
cloudflare:
  zone: example.com
  domain: app.example.com
  allowed_emails: developer@example.com
```

For several people, use comma-separated addresses on the `allowed_emails` line.
There is no “any Google account” policy. The optional `identity_provider_id` chooses
one configured Google provider when several exist. No application files change.

With this global section present, newly launched containers publish their app
port on `127.0.0.1` instead of all host interfaces, so a network client cannot
bypass Google Access by connecting directly to the published port. Existing
containers retain their original bindings until you recreate them when convenient.

## 5. Provision, then start

```sh
structure tunnel setup
structure tunnel start
```

Setup validates the zone, Google provider, wildcard certificate, app-port
collisions, and existing DNS/Access applications. It creates a locally managed
named tunnel for this installation, one wildcard Access application, one explicit
Google/email policy, and a proxied wildcard DNS CNAME. Access is verified before
publishing DNS. Tunnel credentials and provisioning progress are written to a
private `~/.structure/tunnel/state.json`; retain this file so setup can reuse its
resources after interruptions. Re-running setup reconciles the managed resources.

Start checks the protection and DNS again, then launches the connector and a
loopback-only HTTP/WebSocket router. The connector independently validates Access
JWTs for this application's audience. Unknown hostnames receive 404.

Every valid, lowercase DNS-label directory in `apps_dir` maps to its existing
stable Structure host port. Symlink directories are not exposed. The registry is
read on each request, so creating/removing an app needs no tunnel restart and no
Docker event subscription. Apps do not need to be running when setup/start runs.
When an origin cannot be reached, the router returns 502 with an app-unavailable
message. Port collisions stop setup/start; a collision introduced while running
makes routing return 503 until resolved. Stable app ports should remain reserved
for those apps, since routing deliberately does not inspect process ownership.

Dev servers that restrict the HTTP Host header must allow their public hostname
(or `.app.example.com`). Requests preserve the public Host, with forwarded HTTPS
metadata; WebSocket upgrades support development-server hot reload.

Ctrl-C, SIGTERM, and SIGHUP close the router, including upgraded sockets, stop and
reap the connector, and remove temporary runtime credentials. DNS and Access
remain for reuse. Only one setup/start command may own a Structure home at a time.
After an uncatchable kill or power loss, confirm the old processes are gone before
removing a stale `~/.structure/tunnel/command.lock`.

## Migrating existing ngrok hostnames

Exact DNS records take precedence over wildcard records. Setup reports conflicts
instead of silently replacing them. To explicitly move existing ngrok CNAMEs
under `app.example.com` to the new tunnel, run:

```sh
structure tunnel setup --migrate-ngrok
```

This updates only recognized ngrok CNAME targets in that namespace, after Access
protection is installed. Unrelated DNS records and overlapping Access applications
require explicit resolution. The domain root and other `example.com` services are
untouched. Cutover replaces the ngrok route for affected hostnames; keep the
foreground tunnel running when you want them available. DNS changes can take time
to become visible.

## Dependencies and platforms

The implementation uses Node's built-in fetch, HTTP, crypto, filesystem, and child
process APIs. There is no Cloudflare npm SDK or additional runtime npm dependency.
Cloudflare's REST API provisions resources; its native `cloudflared` connector
carries tunnel traffic.

Setup downloads the pinned official connector into `~/.structure/bin/<version>/`
and verifies its SHA-256 digest. Start re-verifies the cached archive and uses the
same version, without an automatic update process. Linux x64/arm64 and macOS
Intel/Apple Silicon assets are supported. macOS archives are extracted in Node;
there is no dependency on systemd, `/proc`, Linux sockets, shell `tar`, or a Docker
image build. A connector update requires updating the pinned version and digests
in `cli/src/tunnel/binary.ts`, then rerunning setup.

Use this with apps published on the same host (including Docker Desktop). A remote
Docker engine's ports are not reachable through the local loopback router. Each
installation gets its own tunnel; pointing the same public namespace at a second
machine is a deliberate DNS migration, not an automatic multi-machine deployment.

## Recover from Access policy changes

If setup reports policies that Structure does not manage, review the configured
`allowed_emails` first, then explicitly restore the dedicated Google/email policy:

```sh
structure tunnel setup --reconcile-access
structure tunnel start
```

The recovery command replaces policy attachments only on Structure's wildcard
Access application. Its new policy permits the configured email addresses and
requires the configured Google provider. Account-level reusable policies and
other applications are not edited or deleted. Existing app-exclusive policies
are replaced, so retain any custom rules you want before choosing this operation.
Normal setup reports policy conflicts before changing local readiness or remote
resources. A failed setup from an older version may have left `ready: false`;
successful reconciliation restores readiness using the existing tunnel.
