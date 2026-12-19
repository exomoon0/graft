import {
  BrowserExecutorHeartbeatReplySchema,
  BrowserExecutorHeartbeatSchema,
} from "@browserkit/protocol";
import {
  createDisconnectAlertController,
  createReconnectScheduler,
  type DisconnectState,
  type ReconnectScheduler,
} from "./disconnect-alert.js";
import { engineDebug } from "./native-debug-log.js";
import type { BrowserIdentity } from "./native-worker-identity.js";

/**
 * Native link transitions are logged on both the extension and the daemon. There used to be no
 * line at all when the link dropped, so a worker that lost its daemon port with neither process
 * restarting was invisible until a Chrome restart. Every drop, reconnect attempt, wake alarm and
 * successful relink is recorded here (in the worker's debug buffer and the Chrome console).
 */
function log(message: string, data?: Record<string, unknown>): void {
  engineDebug("native-link", message, data);
  console.info("Graft native link: " + message, data ?? "");
}

let scheduler: ReconnectScheduler | undefined;

/**
 * The shared reconnect scheduler, built lazily from the real chrome APIs. Lazy matters: tests
 * and other hosts may import this module before any chrome global exists, and importing must
 * never touch chrome by itself. session storage carries the outage across worker sleeps.
 */
function linkScheduler(): ReconnectScheduler {
  scheduler ??= createReconnectScheduler({
    controller: createDisconnectAlertController({
      action: chrome.action,
      storage: chrome.storage?.session,
    }),
    wakeAlarmName: RECONNECT_NOW_ALARM,
    alarms: chrome.alarms,
    log,
  });
  return scheduler;
}

/** Prepare on worker load, browser startup, and wake before a page requests a grant. */
export function installNativeStartup(connect: () => Promise<unknown>, retry: () => void): void {
  const warm = () => {
    void connect().then(
      () => noteLinkUp(),
      () => retry(),
    );
  };
  chrome.runtime.onStartup.addListener(warm);
  // An install or update starts the link from a clean slate: drop any persisted outage state
  // and badge, then let this same warm-up try to connect.
  chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === "install" || details.reason === "update") resetLinkState();
    warm();
  });
  chrome.tabs.onActivated.addListener(warm);
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) warm();
  });
  // A service worker can sleep while the daemon restarts; alarms wake it to retry the link. Keep
  // a slow periodic one as a safety net and let scheduleExecutorReconnect arm a faster one-shot.
  if (chrome.alarms?.create) {
    void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 }).then(
      () => log("periodic wake alarm armed", { name: RECONNECT_ALARM }),
      (error: unknown) => log("periodic wake alarm failed", { error: String(error) }),
    );
  }
  chrome.alarms?.onAlarm.addListener((fired) => {
    if (fired.name !== RECONNECT_ALARM && fired.name !== RECONNECT_NOW_ALARM) return;
    log("wake alarm fired", { name: fired.name });
    warm();
  });
  // Resume a persisted outage (failures, alert) from before this worker slept, then warm up.
  // restore() re-asserts the badge when the outage had already crossed the alert threshold;
  // a generation guard inside the controller stops it overwriting a faster warm-up result.
  void linkScheduler().restore();
  warm();
}

export const RECONNECT_ALARM = "graft-executor-reconnect";
export const RECONNECT_NOW_ALARM = "graft-executor-reconnect-now";
export function logNativeLink(message: string, data?: Record<string, unknown>): void {
  log(message, data);
}
/**
 * Re-establish the browser executor without replaying any browser operation.
 *
 * A MV3 service worker discards plain timers when it sleeps, so a daemon restart that outlasts the
 * short backoff used to leave the link dead until the user restarted Chrome. Alongside the fast
 * timer we arm a one-shot chrome alarm: Chrome wakes the worker to fire it even after sleep, and a
 * fresh bootstrap (new grant, new endpoint) is attempted there. The alarm is cleared once the link
 * is live, so a healthy extension does no extra wake-ups.
 */
export function scheduleExecutorReconnect(connect: () => Promise<unknown>): void {
  linkScheduler().schedule(connect);
}

/**
 * Record one failed attempt and arm the retry through the shared scheduler: a jittered backoff
 * timer for the fast loop, a wake alarm that survives worker sleep, and the red badge plus
 * tooltip once the failure count crosses the alert threshold. See disconnect-alert.ts.
 */
export function scheduleReconnect(connect: () => Promise<unknown>): void {
  linkScheduler().schedule(connect);
}

/**
 * Try to reconnect right now, outside the backoff schedule. This is the toolbar-click and popup
 * path: a user asking for the link gets an immediate attempt instead of waiting out a timer.
 */
export function reconnectNow(connect: () => Promise<unknown>): Promise<unknown> {
  return linkScheduler().reconnectNow(connect);
}

/** Stop retrying once a connection is live: clear the timer, the wake alarm and the backoff. */
export function noteExecutorConnected(): void {
  noteLinkUp();
}

/**
 * The live link landed: stop the retry timer and wake alarm, reset the persisted outage state,
 * and clear the badge plus tooltip. Safe after every successful connection - the clear is
 * idempotent, and a badge left by an earlier worker incarnation is removed as well.
 */
export function noteLinkUp(): void {
  linkScheduler().noteUp();
}

/** Forget the current outage entirely: timers, wake alarm, persisted state, badge and tooltip. */
export function resetLinkState(): void {
  linkScheduler().reset();
}

/** A copy of the current disconnect state, for the popup and tests. */
export function disconnectSnapshot(): DisconnectState {
  return linkScheduler().snapshot();
}

export function startExecutorHeartbeat(
  socket: WebSocket,
  identity: BrowserIdentity,
  build?: () => string | undefined,
  immediate = false,
): number {
  let acknowledged = Date.now();
  const onMessage = (event: MessageEvent) => {
    try {
      const reply = BrowserExecutorHeartbeatReplySchema.safeParse(JSON.parse(String(event.data)));
      if (
        reply.success &&
        reply.data.clientInstanceId === identity.clientInstanceId &&
        reply.data.browserRunId === identity.browserRunId
      )
        acknowledged = Date.now();
    } catch {
      /* Other protocol messages are handled by the worker. */
    }
  };
  socket.addEventListener("message", onMessage);
  const beat = () => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - acknowledged > 65000) {
      log("daemon heartbeat expired; closing link", { silentForMs: Date.now() - acknowledged });
      socket.close(4004, "Daemon heartbeat expired; reconnect required");
      return;
    }
    try {
      const stamp = build?.();
      socket.send(
        JSON.stringify(
          BrowserExecutorHeartbeatSchema.parse({
            kind: "browser.executor.heartbeat",
            ...identity,
            ...(stamp ? { build: stamp } : {}),
          }),
        ),
      );
    } catch {
      log("heartbeat send failed; closing link");
      socket.close(4004, "Executor heartbeat failed");
    }
  };
  // Graft's native worker asks for one immediate beat so a mismatched daemon/extension pair is
  // caught before the first cell instead of waiting a full heartbeat interval.
  if (immediate) beat();
  const timer = globalThis.setInterval(beat, 20000);
  socket.addEventListener(
    "close",
    () => {
      clearInterval(timer);
      socket.removeEventListener("message", onMessage);
    },
    { once: true },
  );
  return timer;
}
