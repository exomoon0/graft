#!/bin/sh
# Runs one always-on Graft remote host: a private virtual display (Xvfb with an xauth cookie,
# no TCP listener), the native-host installer (copies the extension and writes Chrome's
# native-messaging manifests without installing a competing login service), the daemon
# supervisor (restarts the daemon on crash) and real Chrome with the Graft extension auto-loaded.
# It holds a single-writer lock per data directory, checks disk health, watches Chrome/daemon
# health, keeps a persistent dedicated Chrome profile per GRAFT_PROFILE, and shuts children down
# gracefully. All paths come from environment variables; it refuses to run as root so Chrome's
# sandbox stays enabled by default.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  echo "Refusing to run as root: run the Graft remote host as a non-root user so Chrome keeps its sandbox." >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT="${GRAFT_ROOT:-$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)}"
NODE_BIN="${GRAFT_NODE_BIN:-node}"
PROFILE_NAME="${GRAFT_PROFILE:-default}"
case "$PROFILE_NAME" in
  *[!A-Za-z0-9._-]*|'')
    echo "GRAFT_PROFILE must be a short name of letters, digits, dot, dash or underscore." >&2
    exit 1
    ;;
esac
export HOME="${HOME:-/home/graft}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA_DIR="${GRAFT_DATA_DIR:-$XDG_DATA_HOME/graft/data}"
export GRAFT_DATA_DIR="$DATA_DIR"
DISPLAY="${GRAFT_DISPLAY:-${DISPLAY:-:99}}"
export DISPLAY
SCREEN="${GRAFT_SCREEN:-1440x1000x24}"
CHROME_BIN="${GRAFT_CHROME_BIN:-google-chrome}"
PROFILE_ROOT="${GRAFT_PROFILE_ROOT:-$XDG_DATA_HOME/graft/profiles}"
CHROME_PROFILE="${GRAFT_CHROME_PROFILE:-$PROFILE_ROOT/$PROFILE_NAME/chrome}"
# The native-host installer keeps the extension in <dataDir>/extension.
EXTENSION_DIR="${GRAFT_EXTENSION_DIR:-$DATA_DIR/extension}"
LOCK_DIR="${GRAFT_LOCK_DIR:-$DATA_DIR/remote-host.lock}"
XAUTHORITY="${GRAFT_XAUTHORITY:-$DATA_DIR/xvfb.auth}"
WATCHDOG_INTERVAL="${GRAFT_WATCHDOG_INTERVAL:-30}"
MIN_FREE_MB="${GRAFT_MIN_FREE_MB:-512}"
STOP_TIMEOUT="${GRAFT_STOP_TIMEOUT:-10}"
export XAUTHORITY

EXTRA_FLAGS="${GRAFT_CHROME_EXTRA_FLAGS:-}"
case " $EXTRA_FLAGS " in
  *" --remote-debugging"*)
    echo "Refusing --remote-debugging* in GRAFT_CHROME_EXTRA_FLAGS: the remote host exposes no debugging port." >&2
    exit 1
    ;;
  *" --user-data-dir"*)
    echo "Refusing --user-data-dir in GRAFT_CHROME_EXTRA_FLAGS: use GRAFT_PROFILE for the dedicated profile." >&2
    exit 1
    ;;
esac

mkdir -p "$DATA_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$PROFILE_ROOT" "$CHROME_PROFILE"
chmod 700 "$DATA_DIR" "$PROFILE_ROOT" "$CHROME_PROFILE"

XVFB_PID=""
SUPERVISOR_PID=""
CHROME_PID=""
STOPPING=0

terminate_pid() {
  pid="$1"
  [ -n "$pid" ] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    waited=0
    while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$STOP_TIMEOUT" ]; do
      sleep 1
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  STOPPING=1
  trap - TERM INT HUP EXIT
  terminate_pid "$CHROME_PID"
  terminate_pid "$SUPERVISOR_PID"
  terminate_pid "$XVFB_PID"
  rm -rf "$LOCK_DIR"
}
trap cleanup TERM INT HUP EXIT

# Single-writer lock: one host may own this data directory and Chrome profile at a time.
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    return 0
  fi
  holder=""
  if [ -f "$LOCK_DIR/pid" ]; then holder=$(cat "$LOCK_DIR/pid" 2>/dev/null || true); fi
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    echo "Another Graft remote host (pid $holder) holds $LOCK_DIR; refusing a second writer." >&2
    exit 1
  fi
  echo "Removing stale remote-host lock at $LOCK_DIR." >&2
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR"
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
}
acquire_lock

if [ ! -f "$ROOT/apps/native-host/node/native-host.mjs" ]; then
  echo "Graft is not built at $ROOT. Run pnpm install && pnpm build first." >&2
  exit 1
fi
if [ ! -f "$ROOT/apps/cli/dist/cli.js" ]; then
  echo "Graft CLI is not built at $ROOT. Run pnpm install && pnpm build first." >&2
  exit 1
fi

ARCH=$("$SCRIPT_DIR/detect-arch.sh")
case "$ARCH" in
  amd64|arm64) ;;
  *)
    echo "Unsupported CPU architecture: $ARCH" >&2
    exit 1
    ;;
esac
echo "[graft] remote host architecture: $ARCH; profile: $PROFILE_NAME ($CHROME_PROFILE)" >&2

if ! command -v "$CHROME_BIN" >/dev/null 2>&1; then
  echo "Chrome binary not found: $CHROME_BIN. Install Chrome/Chromium or set GRAFT_CHROME_BIN." >&2
  exit 1
fi

check_disk() {
  case "$MIN_FREE_MB" in
    ''|*[!0-9]*)
      echo "GRAFT_MIN_FREE_MB must be a whole number of MiB." >&2
      return 1
      ;;
  esac
  free_kb=$(df -Pk "$DATA_DIR" 2>/dev/null | awk 'NR==2 {print $4}')
  case "$free_kb" in
    ''|*[!0-9]*)
      echo "Disk health check failed: could not read free space for $DATA_DIR." >&2
      return 1
      ;;
  esac
  need_kb=$((MIN_FREE_MB * 1024))
  if [ "$free_kb" -lt "$need_kb" ]; then
    echo "Disk health check failed: ${free_kb} KiB free at $DATA_DIR, need at least ${MIN_FREE_MB} MiB." >&2
    return 1
  fi
  return 0
}
check_disk

if [ "${GRAFT_INSTALL_HOST:-1}" = "1" ]; then
  # The remote-host supervisor owns the daemon; skip the per-user login service so two
  # supervisors never compete for the same data directory.
  GRAFT_INSTALL_SKIP_SERVICE=1 "$NODE_BIN" "$ROOT/apps/native-host/scripts/install.mjs"
fi
if [ ! -f "$EXTENSION_DIR/manifest.json" ]; then
  echo "Graft extension not found at $EXTENSION_DIR. Build Graft and run the installer." >&2
  exit 1
fi

if [ "${GRAFT_START_XVFB:-1}" = "1" ]; then
  if ! command -v Xvfb >/dev/null 2>&1; then
    echo "Xvfb is not installed; install it or set GRAFT_START_XVFB=0 with an existing display." >&2
    exit 1
  fi
  if ! command -v xauth >/dev/null 2>&1; then
    echo "xauth is required to create a private X display cookie." >&2
    exit 1
  fi
  COOKIE=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  (
    umask 077
    : > "$XAUTHORITY"
    xauth -f "$XAUTHORITY" add "$DISPLAY" . "$COOKIE"
  )
  chmod 600 "$XAUTHORITY"
  Xvfb "$DISPLAY" -screen 0 "$SCREEN" -auth "$XAUTHORITY" -nolisten tcp -noreset >"$DATA_DIR/xvfb.log" 2>&1 &
  XVFB_PID=$!
  sleep 1
  if ! kill -0 "$XVFB_PID" 2>/dev/null; then
    echo "Private Xvfb display $DISPLAY failed to start." >&2
    exit 1
  fi
fi

"$NODE_BIN" "$ROOT/apps/native-host/node/native-host.mjs" --daemon-supervisor &
SUPERVISOR_PID=$!

clear_stale_sw_cache() {
  local build_file="$EXTENSION_DIR/build-info.json"
  local marker="$CHROME_PROFILE/graft-extension-build.txt"
  [ -f "$build_file" ] || return 0
  local current
  current=$("$NODE_BIN" -e '
    const fs = require("node:fs");
    try {
      const raw = fs.readFileSync(process.argv[1], "utf8").trim();
      const parsed = JSON.parse(raw);
      process.stdout.write(typeof parsed.build === "string" ? parsed.build.trim() : raw);
    } catch {}
  ' "$build_file" 2>/dev/null || true)
  [ -n "$current" ] || return 0
  local previous=""
  [ -f "$marker" ] && previous=$(cat "$marker" 2>/dev/null || true)
  if [ "$previous" != "$current" ]; then
    rm -rf "$CHROME_PROFILE/Default/Service Worker/ScriptCache"
    printf '%s\n' "$current" > "$marker" 2>/dev/null || true
  fi
}

launch_chrome() {
  clear_stale_sw_cache
  # GRAFT_CHROME_EXTRA_FLAGS is split into words on purpose (for example an explicit opt-in
  # flag on a host whose kernel forbids Chrome's sandbox). The default keeps the sandbox.
  # shellcheck disable=SC2086
  "$CHROME_BIN" \
    --user-data-dir="$CHROME_PROFILE" \
    --load-extension="$EXTENSION_DIR" \
    --disable-extensions-except="$EXTENSION_DIR" \
    --disable-features=DisableLoadExtensionCommandLineSwitch \
    --no-first-run \
    --no-default-browser-check \
    --disable-dev-shm-usage \
    --window-size="${GRAFT_WINDOW_SIZE:-1440,1000}" \
    $EXTRA_FLAGS \
    about:blank &
  CHROME_PID=$!
}

restart_chrome() {
  echo "[graft] restarting Chrome (profile $PROFILE_NAME)" >&2
  terminate_pid "$CHROME_PID"
  CHROME_PID=""
  launch_chrome
}

launch_chrome
health_failures=0
last_health=0

while kill -0 "$SUPERVISOR_PID" 2>/dev/null; do
  if [ "$STOPPING" -eq 1 ]; then break; fi
  if ! check_disk; then exit 1; fi
  if [ -z "$CHROME_PID" ] || ! kill -0 "$CHROME_PID" 2>/dev/null; then
    echo "[graft] Chrome exited; relaunching." >&2
    CHROME_PID=""
    launch_chrome
  fi
  now=$(date +%s)
  if [ $((now - last_health)) -ge "$WATCHDOG_INTERVAL" ]; then
    last_health=$now
    if "$NODE_BIN" "$ROOT/apps/cli/dist/cli.js" doctor --json >/dev/null 2>&1; then
      health_failures=0
    else
      health_failures=$((health_failures + 1))
      echo "[graft] watchdog: doctor health check failed ($health_failures/3)." >&2
      if [ "$health_failures" -ge 3 ]; then
        health_failures=0
        restart_chrome
      fi
    fi
  fi
  sleep 2
done

if [ "$STOPPING" -eq 0 ]; then
  echo "Graft daemon supervisor exited; restarting the host." >&2
  exit 1
fi
