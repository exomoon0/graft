// Daemon-loss alerting for the toolbar action: a persisted reconnect state machine plus the
// badge and tooltip effects that make a sustained outage visible instead of silent.
//
// The state machine is deliberately small and deterministic. Pure transitions decide when the
// alert fires; the controller around them owns the side effects (chrome.action calls and a
// chrome.storage.session copy of the state) so a sleeping service worker resumes the same
// outage instead of starting its retry count over at every wake. session storage survives a
// worker suspension but not a browser restart, which is the right lifetime: after a browser
// restart the link is genuinely re-established from scratch by the startup path anyway.

/** Badge text shown while the daemon is unreachable. One character, so it fits every icon size. */
export const DISCONNECT_BADGE_TEXT = "!";

/** Badge background while the daemon is unreachable: a crisp red, distinct from the idle icon. */
export const DISCONNECT_BADGE_COLOR = "#D92D20";

/** Tooltip shown while the daemon is unreachable. Verbatim user-facing string. */
export const DISCONNECT_TITLE =
  "Graft daemon disconnected - click to reconnect or reload in chrome://extensions";

/** Tooltip restored on reconnect when the host does not supply its own idle title. */
export const CONNECTED_TOOLTIP = "browserkit";

/** First retry wait, in milliseconds. */
export const RECONNECT_BASE_MS = 250;

/** Latest retry wait before jitter, in milliseconds. */
export const RECONNECT_CAP_MS = 30_000;

/** Multiplier applied to the wait after each consecutive failure. */
export const RECONNECT_FACTOR = 2;

/**
 * Consecutive failures allowed in the fast retry loop for one outage. Past this the loop stops
 * arming timers (the slow periodic wake alarm remains the only retry), so a dead daemon costs
 * at most one wake a minute instead of an endless tight loop.
 */
export const RECONNECT_MAX_ATTEMPTS = 10;

/**
 * Alert threshold: the badge and tooltip appear when the consecutive failure count reaches this
 * value. Failures 1-3 schedule retries at roughly 250ms, 500ms and 1000ms (plus jitter) with no
 * badge at all, so a daemon restart that recovers inside the first three retries - about 1.75s
 * of scheduled waits - never flashes an alert.
 */
export const DISCONNECT_ALERT_AFTER_ATTEMPTS = 4;

/** Jitter applied to every wait: the actual wait is within +/-20% of the scheduled wait. */
export const RECONNECT_JITTER_FRACTION = 0.2;

/** session-storage key holding the persisted state between worker wakes. */
export const DISCONNECT_STATE_KEY = "graft-disconnect-alert-v1";

export type DisconnectPhase = "connected" | "reconnecting" | "alerted";

export interface DisconnectState {
  phase: DisconnectPhase;
  /** Consecutive failed link attempts in the current outage. Zero while connected. */
  failures: number;
  /** True once the alert threshold has been crossed in this outage. */
  alerted: boolean;
  /** True once the fast retry loop has given up (failures past RECONNECT_MAX_ATTEMPTS). */
  exhausted: boolean;
  /** Epoch ms of the first failure of this outage, or null while connected. */
  disconnectedSinceMs: number | null;
  /** The jittered wait scheduled after the latest failure, or null when no timer is armed. */
  lastDelayMs: number | null;
}

export function initialDisconnectState(): DisconnectState {
  return {
    phase: "connected",
    failures: 0,
    alerted: false,
    exhausted: false,
    disconnectedSinceMs: null,
    lastDelayMs: null,
  };
}

/** The wait before jitter for a zero-based attempt index: 250ms doubling to a 30s cap. */
export function preJitterDelayMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(Math.trunc(attempt) || 0, 30));
  return Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * RECONNECT_FACTOR ** exponent);
}

/**
 * The actual wait for a zero-based attempt index: the pre-jitter wait scaled by a uniform roll
 * in [1 - RECONNECT_JITTER_FRACTION, 1 + RECONNECT_JITTER_FRACTION]. A stub roll of 0 gives the
 * 0.8 bound and a roll approaching 1 gives the 1.2 bound, so tests can pin both edges.
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const pre = preJitterDelayMs(attempt);
  const roll = Math.min(1, Math.max(0, random()));
  const scaled = Math.round(
    pre * (1 - RECONNECT_JITTER_FRACTION + 2 * RECONNECT_JITTER_FRACTION * roll),
  );
  return Math.max(1, scaled);
}

export function shouldAlert(state: DisconnectState): boolean {
  return state.failures >= DISCONNECT_ALERT_AFTER_ATTEMPTS;
}

export interface FailureOutcome {
  state: DisconnectState;
  /** Wait before the next retry, or null when the fast loop is exhausted. */
  delayMs: number | null;
  /** True only on the transition that first crosses the alert threshold. */
  alertNow: boolean;
}

/** Pure transition for one more failed attempt. This is the whole threshold rule in one place. */
export function stateAfterFailure(
  state: DisconnectState,
  nowMs: number,
  random: () => number = Math.random,
): FailureOutcome {
  const failures = state.failures + 1;
  const alerted = shouldAlert({ ...state, failures });
  const exhausted = failures > RECONNECT_MAX_ATTEMPTS;
  const delayMs = exhausted ? null : backoffDelayMs(failures - 1, random);
  const next: DisconnectState = {
    phase: alerted ? "alerted" : "reconnecting",
    failures,
    alerted,
    exhausted,
    disconnectedSinceMs: state.disconnectedSinceMs ?? nowMs,
    lastDelayMs: delayMs,
  };
  return { state: next, delayMs, alertNow: alerted && !state.alerted };
}

/** Validate a persisted value back into a state; anything malformed reads as a fresh start. */
export function sanitizeDisconnectState(value: unknown): DisconnectState {
  if (!value || typeof value !== "object") return initialDisconnectState();
  const raw = value as Partial<DisconnectState>;
  const failures =
    typeof raw.failures === "number" && Number.isFinite(raw.failures) && raw.failures > 0
      ? Math.trunc(raw.failures)
      : 0;
  if (failures === 0) return initialDisconnectState();
  const alerted = raw.alerted === true || shouldAlert({ ...initialDisconnectState(), failures });
  return {
    phase: alerted ? "alerted" : "reconnecting",
    failures,
    alerted,
    exhausted: failures > RECONNECT_MAX_ATTEMPTS,
    disconnectedSinceMs:
      typeof raw.disconnectedSinceMs === "number" && Number.isFinite(raw.disconnectedSinceMs)
        ? raw.disconnectedSinceMs
        : null,
    lastDelayMs:
      typeof raw.lastDelayMs === "number" && Number.isFinite(raw.lastDelayMs)
        ? raw.lastDelayMs
        : null,
  };
}

export interface DisconnectActionPort {
  setBadgeText(details: { text: string }): Promise<unknown>;
  setBadgeBackgroundColor(details: { color: string }): Promise<unknown>;
  setTitle(details: { title: string }): Promise<unknown>;
}

export interface DisconnectStoragePort {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(key: string): Promise<void>;
}

export interface DisconnectAlertDeps {
  action?: DisconnectActionPort;
  storage?: DisconnectStoragePort;
  now?: () => number;
  random?: () => number;
  /** Tooltip restored on reconnect. Defaults to CONNECTED_TOOLTIP. */
  connectedTitle?: string;
}

export interface DisconnectAlertController {
  snapshot(): DisconnectState;
  /** Re-read the persisted state after a worker wake and re-assert the badge if alerted. */
  restore(): Promise<DisconnectState>;
  /** Record one failed attempt; fires the badge effects on the threshold transition. */
  recordFailure(): FailureOutcome;
  /** Record a live link: reset the machine, persist the reset and clear badge plus tooltip. */
  recordConnected(): DisconnectState;
  /** Same visible result as recordConnected, for install/update handling. */
  reset(): DisconnectState;
  /** Resolves once every persist and action effect queued so far has settled. */
  whenIdle(): Promise<void>;
}

export function createDisconnectAlertController(
  deps: DisconnectAlertDeps = {},
): DisconnectAlertController {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const connectedTitle = deps.connectedTitle ?? CONNECTED_TOOLTIP;
  let state = initialDisconnectState();
  // Bumped by every transition. restore() captures it before its async read so a transition
  // that lands mid-read (a fast successful warm-up, say) is never overwritten by stale storage.
  let generation = 0;
  const pending = new Set<Promise<void>>();

  const track = (work: Promise<unknown>): void => {
    const settled: Promise<void> = Promise.resolve(work).then(
      () => undefined,
      () => undefined,
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
  };

  const persist = (): void => {
    if (!deps.storage) return;
    track(deps.storage.set({ [DISCONNECT_STATE_KEY]: { ...state } }));
  };

  const showAlert = (): void => {
    if (!deps.action) return;
    const action = deps.action;
    track(
      (async () => {
        // Colour first so the text never shows on the default background for a frame.
        await action
          .setBadgeBackgroundColor({ color: DISCONNECT_BADGE_COLOR })
          .catch(() => undefined);
        await action.setBadgeText({ text: DISCONNECT_BADGE_TEXT }).catch(() => undefined);
        await action.setTitle({ title: DISCONNECT_TITLE }).catch(() => undefined);
      })(),
    );
  };

  const clearAlert = (): void => {
    if (!deps.action) return;
    const action = deps.action;
    track(
      (async () => {
        await action.setBadgeText({ text: "" }).catch(() => undefined);
        await action.setTitle({ title: connectedTitle }).catch(() => undefined);
      })(),
    );
  };

  const transitionToConnected = (): DisconnectState => {
    generation += 1;
    state = initialDisconnectState();
    persist();
    clearAlert();
    return { ...state };
  };

  return {
    snapshot(): DisconnectState {
      return { ...state };
    },
    async restore(): Promise<DisconnectState> {
      if (!deps.storage) return { ...state };
      const atRead = generation;
      let stored: Record<string, unknown>;
      try {
        stored = await deps.storage.get(DISCONNECT_STATE_KEY);
      } catch {
        return { ...state };
      }
      if (generation !== atRead) return { ...state };
      state = sanitizeDisconnectState(stored[DISCONNECT_STATE_KEY]);
      if (state.alerted) showAlert();
      return { ...state };
    },
    recordFailure(): FailureOutcome {
      generation += 1;
      const outcome = stateAfterFailure(state, now(), random);
      state = outcome.state;
      persist();
      if (outcome.alertNow) showAlert();
      return { state: { ...state }, delayMs: outcome.delayMs, alertNow: outcome.alertNow };
    },
    recordConnected(): DisconnectState {
      return transitionToConnected();
    },
    reset(): DisconnectState {
      return transitionToConnected();
    },
    async whenIdle(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

export interface ReconnectAlarmPort {
  create(name: string, info: { when?: number; periodInMinutes?: number }): Promise<unknown>;
  clear?(name: string): Promise<unknown>;
}

export interface ReconnectSchedulerDeps {
  controller: DisconnectAlertController;
  /** Name of the one-shot wake alarm armed alongside every fast timer. */
  wakeAlarmName: string;
  alarms?: ReconnectAlarmPort;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => number;
  clearTimer?: (handle: number) => void;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

export interface ReconnectScheduler {
  schedule(connect: () => Promise<unknown>): void;
  reconnectNow(connect: () => Promise<unknown>): Promise<unknown>;
  noteUp(): void;
  reset(): void;
  snapshot(): DisconnectState;
  restore(): Promise<DisconnectState>;
}

/** Wake-alarm delay used once the fast loop is exhausted: one slow retry a minute. */
export const RECONNECT_EXHAUSTED_WAKE_MS = 60_000;

/**
 * The reconnect scheduler: pairs the alert controller's counting with the two timers a service
 * worker can actually rely on - a fast in-memory timer for the lively phase, and a one-shot
 * chrome alarm (at least 30s out) that still fires after the worker has been put to sleep.
 * The alarm is re-armed on every schedule call, even while a timer is pending, because only
 * the timer dies with the worker. Once the attempt ceiling is passed no fast timer is armed
 * any more; the exhausted wake alarm (and any host periodic alarm) is the only retry left.
 */
export function createReconnectScheduler(deps: ReconnectSchedulerDeps): ReconnectScheduler {
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs));
  const clearTimer = deps.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  const log = deps.log ?? (() => undefined);
  let timer: number | undefined;

  const armWakeAlarm = (whenMs: number): void => {
    if (!deps.alarms) return;
    try {
      void Promise.resolve(deps.alarms.create(deps.wakeAlarmName, { when: whenMs })).catch(
        () => undefined,
      );
    } catch {
      /* Alarms are a safety net; a failed arm never blocks the fast timer. */
    }
  };

  const clearWakeAlarm = (): void => {
    try {
      void Promise.resolve(deps.alarms?.clear?.(deps.wakeAlarmName)).catch(() => undefined);
    } catch {
      /* See armWakeAlarm. */
    }
  };

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const scheduler: ReconnectScheduler = {
    schedule(connect): void {
      const outcome = deps.controller.recordFailure();
      const { delayMs } = outcome;
      armWakeAlarm(
        now() +
          (outcome.state.exhausted
            ? RECONNECT_EXHAUSTED_WAKE_MS
            : Math.max(delayMs ?? 30_000, 30_000)),
      );
      log("reconnect scheduled", {
        delayMs,
        failures: outcome.state.failures,
        alerted: outcome.state.alerted,
        exhausted: outcome.state.exhausted,
        wakeAlarm: deps.alarms ? "armed" : "unavailable",
      });
      if (outcome.state.exhausted) return;
      if (timer !== undefined) return;
      timer = setTimer(() => {
        timer = undefined;
        log("reconnect attempt (timer)");
        void connect().then(
          () => scheduler.noteUp(),
          () => scheduler.schedule(connect),
        );
      }, delayMs ?? RECONNECT_CAP_MS);
    },
    reconnectNow(connect): Promise<unknown> {
      // A user-initiated try replaces a pending backoff timer so the two cannot double up; a
      // failed try counts as the latest failure and goes through the normal schedule.
      stopTimer();
      return connect().then(
        (connection) => {
          scheduler.noteUp();
          return connection;
        },
        (error: unknown) => {
          scheduler.schedule(connect);
          throw error;
        },
      );
    },
    noteUp(): void {
      stopTimer();
      clearWakeAlarm();
      deps.controller.recordConnected();
      log("link up; reconnect stopped");
    },
    reset(): void {
      stopTimer();
      clearWakeAlarm();
      deps.controller.reset();
      log("link state reset");
    },
    snapshot(): DisconnectState {
      return deps.controller.snapshot();
    },
    restore(): Promise<DisconnectState> {
      return deps.controller.restore();
    },
  };
  return scheduler;
}
