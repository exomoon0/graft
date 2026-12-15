// Sleep / network-switch recovery for long-lived sessions (the daemon socket, poll loops):
// a heartbeat that notices the machine slept (the wall clock jumps past a whole missed beat)
// and probes at once instead of waiting out the interval, plus capped exponential backoff
// for reconnects and retries. Everything time-related is injectable, so tests drive it with
// fake clocks and schedulers — no real timers, no real sockets.

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** Random source in [0, 1), injected for deterministic tests. */
  random?: () => number;
}

/** Capped exponential backoff for `attempt` (0-based), jittered to at least half the cap. */
export function nextBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = options.baseMs ?? 1_000;
  const maxMs = options.maxMs ?? 30_000;
  const random = options.random ?? Math.random;
  const capped = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(capped * (0.5 + 0.5 * Math.min(1, Math.max(0, random()))));
}

/** True when the gap between two ticks is far beyond one interval: the machine slept or stalled. */
export function isWakeGap(lastTickMs: number, nowMs: number, intervalMs: number): boolean {
  return nowMs - lastTickMs > intervalMs * 2;
}

export interface HeartbeatOptions {
  intervalMs: number;
  /** Fires on every beat — and immediately after a wake, so a stale socket is probed at once. */
  onHeartbeat(): void;
  /** Fires when a beat arrives after a sleep-sized gap, before that beat's onHeartbeat. */
  onWake?(): void;
  now?: () => number;
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export interface Heartbeat {
  stop(): void;
  /** A sign of life from the peer (any inbound message); wakes are measured from flips of this. */
  noteActivity(): void;
  /** When the last beat (or wake) fired, in the injected clock's milliseconds. */
  lastBeatAt(): number;
}

/**
 * Runs `onHeartbeat` every `intervalMs`. Timers do not fire while a laptop sleeps, so the first
 * beat after a wake carries a gap far larger than the interval: `onWake` fires, then the beat
 * itself probes the (possibly half-open) socket right away rather than after a full interval.
 */
export function createHeartbeat(options: HeartbeatOptions): Heartbeat {
  const now = options.now ?? Date.now;
  const setIntervalFn =
    options.setIntervalFn ?? ((callback: () => void, ms: number) => setInterval(callback, ms));
  const clearIntervalFn =
    options.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));
  let lastBeat = now();
  let stopped = false;
  const beat = (): void => {
    if (stopped) return;
    const at = now();
    const woke = isWakeGap(lastBeat, at, options.intervalMs);
    lastBeat = at;
    if (woke) options.onWake?.();
    options.onHeartbeat();
  };
  const handle = setIntervalFn(beat, options.intervalMs);
  return {
    stop(): void {
      stopped = true;
      clearIntervalFn(handle);
    },
    noteActivity(): void {
      lastBeat = now();
    },
    lastBeatAt(): number {
      return lastBeat;
    },
  };
}

/** The slice of a ws-style socket the recovery helpers need (`on("close"|"error")` reports loss). */
export interface RecoverableSocket {
  send?(data: string): void;
  ping?(callback?: (error?: Error) => void): void;
  terminate?(): void;
  close?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ReconnectOptions<S extends RecoverableSocket> {
  /** Opens one socket; rejects when the attempt itself fails. */
  connect(): Promise<S>;
  /** Fires with each live socket (attach message/close listeners there). */
  onSocket?(socket: S, attempt: number): void;
  /** Fires when a socket dies and a reconnect is being scheduled after `delayMs`. */
  onReconnect?(attempt: number, delayMs: number): void;
  signal?: AbortSignal;
  backoff?: BackoffOptions;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Keeps a socket connected across drops (daemon restart, sleep, Wi-Fi switch): when the live
 * socket errors or closes, it waits a jittered backoff and connects again, until `signal`
 * aborts or `stop()` is called. A socket closed through `stop()` never reconnects.
 */
export class ReconnectingSocket<S extends RecoverableSocket> {
  private stopped = false;
  private socket: S | undefined;
  private attempt = 0;
  private readonly controller = new AbortController();

  constructor(private readonly options: ReconnectOptions<S>) {}

  /** Connects now and keeps reconnecting; resolves when stopped/aborted, rejects only if
   *  `connect()` fails before the first socket ever landed and no retry is possible. */
  async start(): Promise<void> {
    for (;;) {
      if (this.stopped || this.isAborted()) return;
      let socket: S;
      try {
        socket = await this.options.connect();
      } catch (error) {
        if (this.attempt === 0 && this.socket === undefined) throw error;
        await this.wait();
        continue;
      }
      this.socket = socket;
      const attempt = this.attempt;
      this.attempt = 0;
      this.options.onSocket?.(socket, attempt);
      await this.untilLost(socket);
      if (this.socket === socket) this.socket = undefined;
      if (this.stopped || this.isAborted()) return;
      await this.wait();
    }
  }

  /** Stops reconnecting and closes the current socket, if any. */
  stop(): void {
    this.stopped = true;
    this.controller.abort();
    if (this.socket) this.tryClose(this.socket);
    this.socket = undefined;
  }

  /** The live socket, or undefined between reconnects. */
  current(): S | undefined {
    return this.socket;
  }

  private isAborted(): boolean {
    return (
      this.stopped || (this.options.signal?.aborted ?? false) || this.controller.signal.aborted
    );
  }

  private async wait(): Promise<void> {
    const delayMs = nextBackoffMs(this.attempt++, this.options.backoff);
    this.options.onReconnect?.(this.attempt, delayMs);
    const external = this.options.signal;
    const signal = external
      ? AbortSignal.any([this.controller.signal, external])
      : this.controller.signal;
    await (this.options.sleep ?? defaultSleep)(delayMs, signal);
  }

  /** Resolves when the socket closes/errors, or when stop()/the signal ends the wait. */
  private untilLost(socket: S): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        this.controller.signal.removeEventListener("abort", done);
        this.options.signal?.removeEventListener("abort", done);
        resolve();
      };
      socket.on("close", done);
      socket.on("error", done);
      this.controller.signal.addEventListener("abort", done, { once: true });
      this.options.signal?.addEventListener("abort", done, { once: true });
      if (this.isAborted()) done();
    });
  }

  private tryClose(socket: S): void {
    try {
      if (socket.terminate) socket.terminate();
      else socket.close?.();
    } catch {
      // Already gone: stopping is done.
    }
  }
}
