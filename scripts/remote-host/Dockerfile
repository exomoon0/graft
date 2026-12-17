# Self-hosted always-on Graft remote host: private Xvfb + Chrome/Chromium + the Graft extension
# + daemon supervisor. Build from the repository root:
#   docker build -f scripts/remote-host/Dockerfile -t graft-remote:local .
# Or use scripts/remote-host/docker-compose.yml. The image is multi-architecture aware: amd64
# uses Google Chrome stable; arm64 (for example Oracle ARM64) tries the arm64 Chrome package and
# falls back to Debian Chromium. Set GRAFT_CHROME_DEB_URL to pin another .deb. This image runs
# Chrome as the non-root `graft` user with Chrome's sandbox enabled; do not add --no-sandbox
# unless the host kernel makes it unavoidable (see docs/remote-host.md).
FROM node:22-bookworm-slim

ARG TARGETARCH
ARG GRAFT_CHROME_DEB_URL=""

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg xvfb xauth fonts-liberation \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdrm2 \
    libgbm1 libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 \
    libxfixes3 libxkbcommon0 libxrandr2 libxss1 libxtst6 libgtk-3-0 libx11-xcb1 \
    libxshmfence1 xdg-utils \
  && ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
  && case "$ARCH" in amd64|arm64) ;; *) echo "Unsupported architecture: $ARCH (supported: amd64, arm64)" >&2; exit 1;; esac \
  && CHROME_URL="${GRAFT_CHROME_DEB_URL:-https://dl.google.com/linux/direct/google-chrome-stable_current_${ARCH}.deb}" \
  && if curl -fsSL "$CHROME_URL" -o /tmp/google-chrome.deb; then \
       apt-get install -y --no-install-recommends /tmp/google-chrome.deb; \
     else \
       echo "Chrome .deb unavailable for $ARCH at $CHROME_URL; installing Debian Chromium fallback." >&2; \
       apt-get install -y --no-install-recommends chromium \
       && ln -sf /usr/bin/chromium /usr/local/bin/google-chrome; \
     fi \
  && rm -f /tmp/google-chrome.deb \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@11.4.0 --activate

WORKDIR /opt/graft
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
RUN printf '#!/bin/sh\nexec node /opt/graft/apps/cli/dist/cli.js "$@"\n' > /usr/local/bin/graft \
  && chmod 0755 /usr/local/bin/graft

RUN useradd --create-home --home-dir /home/graft --uid 10001 --shell /usr/sbin/nologin graft \
  && mkdir -p /home/graft/.local/share /home/graft/.config \
  && chown -R graft:graft /home/graft
COPY scripts/remote-host/run-host.sh /usr/local/bin/graft-remote-host
RUN chmod 0755 /usr/local/bin/graft-remote-host

ENV HOME=/home/graft \
    XDG_DATA_HOME=/home/graft/.local/share \
    XDG_CONFIG_HOME=/home/graft/.config \
    GRAFT_DATA_DIR=/home/graft/.local/share/graft/data \
    GRAFT_PROFILE=default
USER graft
ENTRYPOINT ["/usr/local/bin/graft-remote-host"]
