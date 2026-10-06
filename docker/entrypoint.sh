#!/bin/sh
set -e

# A Docker restart keeps /tmp. Never let a new terminal attach using the previous
# supervisor's mailbox socket while database/app setup is still running.
if [ "${STRUCTURE_PERSISTENT:-}" = "1" ]; then
  rm -f /tmp/structure-runtime.json /tmp/structure-codex-ready.json
fi

# On Debian the PostgreSQL binaries (pg_ctl, initdb, pg_isready) live under
# /usr/lib/postgresql/<version>/bin rather than on the default PATH. Add them so
# the commands below resolve. gosu/su-exec preserves this exported PATH when
# dropping to `dev`, so the su-exec calls see it too. No-op on the Alpine image
# (the glob matches nothing and postgres is already on PATH there).
for d in /usr/lib/postgresql/*/bin; do
  [ -d "$d" ] && export PATH="$d:$PATH"
done

# --- Privilege / UID remapping (Linux host-permission fix) ---------------------
# On macOS, Docker Desktop maps container file ownership back to the host user,
# so files written to bind mounts are owned by the host user automatically.
# On Linux there is no such mapping: files the container writes land on the host
# owned by the container user's raw UID/GID. To keep bind-mounted files (app dir,
# db/, .claude state) owned by the host user, the CLI passes HOST_UID/HOST_GID on
# Linux and we remap `dev` to match before doing any work. When they are unset
# (macOS, or API-key runs), we leave `dev` as-is.
if [ -n "$HOST_UID" ] && [ -n "$HOST_GID" ]; then
  CUR_UID=$(id -u dev)
  CUR_GID=$(id -g dev)

  # The node:alpine base already uses uid/gid 1000 for the `node` user, which is
  # exactly the common host UID/GID. If the target IDs are taken by some OTHER
  # user/group, move that occupant to a free high ID so `dev` can claim them.
  if [ "$HOST_GID" != "$CUR_GID" ]; then
    occupant=$(getent group "$HOST_GID" | cut -d: -f1)
    if [ -n "$occupant" ] && [ "$occupant" != "dev" ]; then
      groupmod -g 59999 "$occupant" 2>/dev/null || true
    fi
    groupmod -g "$HOST_GID" dev
  fi
  if [ "$HOST_UID" != "$CUR_UID" ]; then
    occupant=$(getent passwd "$HOST_UID" | cut -d: -f1)
    if [ -n "$occupant" ] && [ "$occupant" != "dev" ]; then
      usermod -u 59999 "$occupant" 2>/dev/null || true
    fi
    usermod -u "$HOST_UID" dev
  fi

  # usermod/groupmod update dev's own files, but not the bind-mounted dirs or
  # dirs the image created before the remap — re-own them explicitly.
  chown -R "$HOST_UID:$HOST_GID" /home/dev /var/lib/postgresql /run/postgresql /app 2>/dev/null || true
fi

# Helper: run a command as dev (dropping from root) when we're currently root.
run_as_dev() {
  if [ "$(id -u)" = "0" ]; then
    exec su-exec dev "$@"
  else
    exec "$@"
  fi
}

# Copy workspace files from staging to /app (bind mounts cause EBUSY with pnpm)
[ -f /structure-staging/workspace.yaml ] && cp /structure-staging/workspace.yaml /app/pnpm-workspace.yaml
[ -f /structure-staging/package.json ] && cp /structure-staging/package.json /app/package.json

# Preserve the existing Claude argv: its sandbox env selects the legacy target.
settings_target="${STRUCTURE_SETTINGS_TARGET:-}"
if [ -z "$settings_target" ] && [ "${CLAUDE_CODE_SANDBOXED:-}" = "1" ]; then
  settings_target=/home/dev/.claude/settings.json
fi
if [ -n "$settings_target" ]; then
  mkdir -p "$(dirname "$settings_target")"
  if [ -f /structure-staging/settings.json ]; then
    cp /structure-staging/settings.json "$settings_target"
  fi
  chown dev:dev "$(dirname "$settings_target")" "$settings_target" 2>/dev/null || true
fi

# Docker creates nested mount parents as root. Own only the directories here,
# leaving shared credential files untouched by this step.
for d in /home/dev/.cache /home/dev/.codex /home/dev/.local /home/dev/.local/share /home/dev/.local/share/opencode /home/dev/.config /home/dev/.config/opencode; do
  mkdir -p "$d"
  chown dev:dev "$d" 2>/dev/null || true
done

# Codex persists project trust and preferences using atomic renames. Its config
# must be a normal writable file, not a bind mount (even an rw file mount would
# reject replacement with EBUSY). Seed a private copy once per container startup.
if [ -f /structure-staging/codex-config.toml ]; then
  cp /structure-staging/codex-config.toml /home/dev/.codex/config.toml
  chown dev:dev /home/dev/.codex/config.toml
fi

# Ensure the (possibly freshly bind-mounted) postgres data dir is owned by dev
# before init/start. Harmless on macOS; required on Linux for a brand-new db/.
if [ "$(id -u)" = "0" ]; then
  chown dev:dev /var/lib/postgresql/data 2>/dev/null || true
fi

# Initialize PostgreSQL if data directory is empty
if [ -z "$(ls -A /var/lib/postgresql/data 2>/dev/null)" ]; then
  echo "Initializing PostgreSQL..."
  su-exec dev initdb -D /var/lib/postgresql/data -A trust > /dev/null
  su-exec dev sh -c 'echo "host all all 0.0.0.0/0 trust" >> /var/lib/postgresql/data/pg_hba.conf'
  su-exec dev sh -c "echo \"listen_addresses='*'\" >> /var/lib/postgresql/data/postgresql.conf"
fi

# Start PostgreSQL (as dev), clearing any stale postmaster.pid first.
#
# Containers are killed without a clean Postgres shutdown (Ctrl-C, session close,
# --rm teardown), leaving a stale postmaster.pid in the bind-mounted data dir.
# Its recorded PID is meaningless in a fresh container's PID namespace, but
# pg_ctl sees it and refuses to start ("another server might be running").
# --rm + --name guarantee no real server is running against this data dir at
# startup, so removing the pid is safe. Retry a few times because crash-recovery
# over a bind mount can intermittently fail on the first attempt.
started=""
for attempt in 1 2 3 4 5; do
  rm -f /var/lib/postgresql/data/postmaster.pid
  if su-exec dev pg_ctl -D /var/lib/postgresql/data -l /var/lib/postgresql/logfile -w start; then
    started="yes"
    break
  fi
  echo "PostgreSQL failed to start (attempt $attempt/5); retrying..."
  [ -f /var/lib/postgresql/logfile ] && tail -5 /var/lib/postgresql/logfile
  su-exec dev pg_ctl -D /var/lib/postgresql/data -m immediate stop > /dev/null 2>&1 || true
  sleep 2
done

if [ -z "$started" ]; then
  echo "ERROR: PostgreSQL could not start after 5 attempts. Last log:"
  [ -f /var/lib/postgresql/logfile ] && cat /var/lib/postgresql/logfile
  exit 1
fi

# Wait for PostgreSQL to be ready
until su-exec dev pg_isready -q; do
  sleep 1
done

echo "PostgreSQL ready"

# Run app setup if exists. Use bash: app setup.sh scripts commonly rely on bash
# features (set -o pipefail, source, [[ ]]). Both images ship bash.
if [ -f "./setup.sh" ]; then
  echo "Running setup.sh..."
  su-exec dev bash ./setup.sh
  echo "---"
fi

# Workspace-wide mailbox service. Auth/setup containers do not opt in.
if [ -n "${STRUCTURE_MAIL_APP:-}${STRUCTURE_LAUNCHER_CONFIG:-}" ]; then
  run_as_dev node /usr/local/lib/structure/mail/dist/supervisor.mjs "$@"
fi

# Execute the command passed to docker as dev
run_as_dev "$@"
