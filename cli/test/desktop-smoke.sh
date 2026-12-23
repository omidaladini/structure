#!/usr/bin/env bash
# Run from a full checkout. Only dependency installation and builds need network.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$HOME/.docker/bin:$PATH:/Applications/Docker.app/Contents/Resources/bin:$HOME/Applications/Docker.app/Contents/Resources/bin"
if ! docker info --format '{{.OperatingSystem}} ({{.Architecture}})' ; then
  echo 'Open Docker Desktop and wait for its engine to start.' >&2
  exit 1
fi
npm ci --prefix cli
npm run typecheck --prefix cli
npm test --prefix cli
python3 cli/test/terminal-smoke.py
./structure build
cd cli
if [ "$(uname -s)" = Darwin ]; then
  # Never share native macOS node_modules with the Linux file worker.
  docker run --rm --entrypoint sh --user node \
    -v "$PWD/package.json:/src/package.json:ro" -v "$PWD/package-lock.json:/src/package-lock.json:ro" \
    -v "$PWD/src:/src/src:ro" -v "$PWD/test:/src/test:ro" structure:debian -ec '
      work=$(mktemp -d)
      cd "$work"
      cp -R /src/. .
      npm ci --no-audit --no-fund
      node --test test/mcp-files.test.mjs
    '
fi
npm run test:containers
npm run test:mcp-mailbox -- --built-image
python3 test/lifecycle-smoke.py
python3 test/launcher-smoke.py
python3 test/all-smoke.py
echo 'Local workspace checks passed. Provider sign-ins and tunnels were left untouched.'
