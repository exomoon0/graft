#!/bin/sh
# One-command systemd install for an always-on Graft remote host. Run from a built checkout as root:
#   sudo ./scripts/remote-host/install-systemd.sh
# It renders graft-remote-host.service.in with this checkout, Node and user paths, creates a
# private environment file (with a generated GRAFT_REMOTE_SESSION_SECRET) if none exists, enables
# the unit and starts it. Re-run it after moving the checkout or changing paths.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root (for example: sudo $0)" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
RUN_USER="${GRAFT_USER:-${SUDO_USER:-$(id -un)}}"
RUN_GROUP=$(id -gn "$RUN_USER")
RUN_HOME=$(getent passwd "$RUN_USER" | cut -d: -f6 || true)
if [ -z "$RUN_HOME" ]; then
  echo "Could not find the home directory for $RUN_USER." >&2
  exit 1
fi
NODE_BIN="${GRAFT_NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "Node.js 22.19 or newer is required on PATH (or set GRAFT_NODE_BIN)." >&2
  exit 1
fi
DATA_DIR="${GRAFT_DATA_DIR:-$RUN_HOME/.local/share/graft/data}"
PROFILE_NAME="${GRAFT_PROFILE:-default}"
DISPLAY_VALUE="${GRAFT_DISPLAY:-:99}"
ENV_FILE="${GRAFT_ENV_FILE:-/etc/graft-remote-host.env}"
UNIT_PATH="${GRAFT_UNIT_PATH:-/etc/systemd/system/graft-remote-host.service}"
TEMPLATE="$SCRIPT_DIR/graft-remote-host.service.in"

if [ ! -f "$ROOT/apps/native-host/node/native-host.mjs" ]; then
  echo "Graft is not built at $ROOT. Run pnpm install && pnpm build first." >&2
  exit 1
fi
if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemctl is not available; use scripts/remote-host/docker-compose.yml instead." >&2
  exit 1
fi

install -d -o "$RUN_USER" -g "$RUN_GROUP" -m 700 "$RUN_HOME/.local" "$RUN_HOME/.local/share" "$RUN_HOME/.local/share/graft" "$DATA_DIR"
install -d -o "$RUN_USER" -g "$RUN_GROUP" -m 700 "$RUN_HOME/.config"

if [ ! -f "$ENV_FILE" ]; then
  SECRET=$("$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# Graft remote host environment. Keep this file private (chmod 600).
# Edit these values to enable push notifications and named remote targets.
GRAFT_DATA_DIR=$DATA_DIR
GRAFT_REMOTE_SESSION_SECRET=$SECRET
GRAFT_REMOTE_VIEW_SERVER=1
# GRAFT_REMOTE_VIEW_BASE_URL=https://graft.example.test
# GRAFT_PUBLIC_URL=https://graft.example.test
# GRAFT_ALLOWED_HOSTS=graft.example.test
# GRAFT_TRUSTED_PROXIES=127.0.0.1,::1
# GRAFT_HANDOFF_NOTIFY={"provider":"ntfy","topic":"graft-handoffs","url":"https://ntfy.sh","remoteViewBaseUrl":"https://graft.example.test","allowedSites":["example.com"],"quietHours":{"start":"22:00","end":"07:00","timezone":"UTC"}}
# Tab send remotes are configured on the sending machine with: graft remote add <name> <url>
EOF
  )
fi
chmod 600 "$ENV_FILE"

escape() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }
mkdir -p "$(dirname "$UNIT_PATH")"
sed \
  -e "s|@GRAFT_ROOT@|$(escape "$ROOT")|g" \
  -e "s|@GRAFT_NODE_BIN@|$(escape "$NODE_BIN")|g" \
  -e "s|@GRAFT_USER@|$(escape "$RUN_USER")|g" \
  -e "s|@GRAFT_GROUP@|$(escape "$RUN_GROUP")|g" \
  -e "s|@GRAFT_HOME@|$(escape "$RUN_HOME")|g" \
  -e "s|@GRAFT_DATA_DIR@|$(escape "$DATA_DIR")|g" \
  -e "s|@GRAFT_PROFILE@|$(escape "$PROFILE_NAME")|g" \
  -e "s|@GRAFT_DISPLAY@|$(escape "$DISPLAY_VALUE")|g" \
  -e "s|@GRAFT_ENV_FILE@|$(escape "$ENV_FILE")|g" \
  "$TEMPLATE" > "$UNIT_PATH"
if grep -q '@[A-Z_][A-Z_]*@' "$UNIT_PATH"; then
  echo "Unreplaced placeholder left in $UNIT_PATH" >&2
  exit 1
fi
chmod 644 "$UNIT_PATH"
systemctl daemon-reload
systemctl enable --now graft-remote-host.service
systemctl --no-pager --full status graft-remote-host.service || true
