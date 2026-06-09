#!/bin/sh
set -e

# Copy workspace files from staging to /app (bind mounts cause EBUSY with pnpm)
[ -f /tmp/structure-workspace.yaml ] && cp /tmp/structure-workspace.yaml /app/pnpm-workspace.yaml
[ -f /tmp/structure-package.json ] && cp /tmp/structure-package.json /app/package.json

# Copy shared Claude credentials and settings into per-app .claude/
[ -f /tmp/structure-credentials.json ] && cp /tmp/structure-credentials.json /home/dev/.claude/.credentials.json
[ -f /tmp/structure-settings.json ] && cp /tmp/structure-settings.json /home/dev/.claude/settings.json

# Initialize PostgreSQL if data directory is empty
if [ -z "$(ls -A /var/lib/postgresql/data 2>/dev/null)" ]; then
  echo "Initializing PostgreSQL..."
  initdb -D /var/lib/postgresql/data -A trust > /dev/null
  echo "host all all 0.0.0.0/0 trust" >> /var/lib/postgresql/data/pg_hba.conf
  echo "listen_addresses='*'" >> /var/lib/postgresql/data/postgresql.conf
fi

# Start PostgreSQL in background
pg_ctl -D /var/lib/postgresql/data -l /var/lib/postgresql/logfile start

# Wait for PostgreSQL to be ready
until pg_isready -q; do
  sleep 1
done

echo "PostgreSQL ready"

# Run app setup if exists
if [ -f "./setup.sh" ]; then
  echo "Running setup.sh..."
  sh ./setup.sh
  echo "---"
fi

# Execute the command passed to docker
exec "$@"
