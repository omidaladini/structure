#!/usr/bin/env bash
# Compile the native PTY dependency for the container, even on a Mac host.
set -euo pipefail
cd "$(dirname "$0")/../../docker"
image=$(docker build -q --build-arg "BASE_IMAGE=${1:-structure:latest}" -f - . <<'DOCKER'
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
WORKDIR /test
COPY mail/package.json mail/package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY terminal.mjs /terminal.mjs
COPY mail/build.mjs mail/tsconfig.json ./
COPY mail/src/ ./src/
COPY mail/web/ ./web/
COPY mail/test/ ./test/
RUN npm run typecheck && npm run build
DOCKER
)
docker run --rm --init --network none --user dev --entrypoint sh -w /test "$image" -ec '
  initdb -D /tmp/pg -A trust >/dev/null
  pg_ctl -D /tmp/pg -l /tmp/postgres.log -w start
  npm test
  node test/web-history.mjs
'
