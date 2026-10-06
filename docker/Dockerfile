FROM node:22-alpine

# Disable corepack download prompts
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Set SHELL for Claude Code (needs bash, not just sh)
ENV SHELL=/bin/bash

# Configure Puppeteer to use system Chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV CHROME_BIN=/usr/bin/chromium-browser

# Install sudo, bash, su-exec, shadow, and Chromium for headless browser testing.
# su-exec lets the entrypoint (running as root) drop privileges to `dev` after
# optionally remapping dev's UID/GID to the host user's on Linux.
# shadow provides usermod/groupmod, used by the entrypoint to do that remap.
RUN apk add --no-cache sudo bash su-exec shadow chromium chromium-chromedriver nss freetype harfbuzz ca-certificates ttf-freefont

# Add PostgreSQL
RUN apk add --no-cache postgresql postgresql-contrib

# Install pnpm
RUN corepack enable && corepack prepare pnpm@latest --activate

# Structure supplies exact releases; changed versions invalidate these layers.
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"

# Keep additional harnesses in a separate layer to preserve the Claude cache.
ARG CODEX_VERSION=latest
ARG OPENCODE_VERSION=latest
RUN npm install -g "@openai/codex@${CODEX_VERSION}" "opencode-ai@${OPENCODE_VERSION}"

# Create non-root user with sudo access
RUN addgroup -S dev && adduser -S dev -G dev \
    && echo "dev ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

# Create postgres data directory and runtime directory
RUN mkdir -p /var/lib/postgresql/data && chown -R dev:dev /var/lib/postgresql
RUN mkdir -p /run/postgresql && chown dev:dev /run/postgresql

# Create app directory and set ownership
WORKDIR /app
RUN chown -R dev:dev /app

# Install the same pinned terminal-only Zellij on Alpine and Debian.
COPY install-zellij.mjs /tmp/install-zellij.mjs
RUN node /tmp/install-zellij.mjs && rm /tmp/install-zellij.mjs

# Copy entrypoint
COPY launcher.mjs menu.mjs terminal.mjs visuals.mjs scene.mjs all.mjs zellij.kdl structure-ui.wasm /usr/local/lib/structure/
# Build mailbox runtime and its PTY module against this image's libc.
RUN apk add --no-cache python3 make g++
COPY mail/package.json mail/package-lock.json /usr/local/lib/structure/mail/
RUN cd /usr/local/lib/structure/mail && npm ci
COPY mail/src/ /usr/local/lib/structure/mail/src/
COPY mail/web/ /usr/local/lib/structure/mail/web/
COPY mail/build.mjs /usr/local/lib/structure/mail/
RUN cd /usr/local/lib/structure/mail && npm run build && npm prune --omit=dev

COPY --chown=dev:dev zellij-cache/ /home/dev/.cache/zellij/
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Entrypoint starts as root so it can remap `dev` to the host UID/GID on Linux,
# then drops to `dev` (via su-exec) to run the actual command. `dev` has sudo.
ENTRYPOINT ["/entrypoint.sh"]
CMD ["/bin/sh"]
