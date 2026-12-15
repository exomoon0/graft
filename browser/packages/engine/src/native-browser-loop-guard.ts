// Stuck-loop detection and the wall-clock cap for a cell: the same action landing on the same
// unchanged state over and over is a loop, not progress. The guard nudges the model once, then
// reports stuck so the host can pause into a hand-off (the tunnel/QR hand-off session on the
// daemon side) instead of burning turns. The wall clock does the same when a cell simply runs
// long. Both are pure: the host hashes each step's action and resulting state (signatureOf —
// the raw step may carry typed secrets, so only a hash is ever kept) and acts on the verdict.

export const LOOP_NUDGE =
  "this exact action on this exact page state has repeated: try a different action, or hand off with bu.handoff if the page cannot move";
export const LOOP_HANDOFF =
  "Graft paused this run: the same action kept landing on the same unchanged page. Take over in the tab, then click Done to continue, or Cancel to stop.";
export const WALL_CLOCK_HANDOFF =
  "Graft paused this run: it has been running a long time. Take over in the tab, then click Done to continue, or Cancel to stop.";
/** Default per-cell wall clock before the pause-to-human handoff. */
export const DEFAULT_WALL_CLOCK_MS = 20 * 60_000;

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
}

/** FNV-1a over a stable serialization: a short signature for an action+state pair. */
export function signatureOf(value: unknown): string {
  const text = stable(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export type LoopVerdict = "ok" | "nudged" | "stuck";

export interface LoopGuardOptions {
  /** Consecutive identical action+state pairs before the one nudge. Default 3. */
  nudgeAt?: number;
  /** Consecutive identical pairs before stuck (handoff). Default nudgeAt + 2. */
  stuckAt?: number;
}

export class LoopGuard {
  private signature: string | undefined;
  private repeats = 0;
  private nudgedFor: string | undefined;
  private stuckFiredFor: string | undefined;
  private readonly nudgeAt: number;
  private readonly stuckAt: number;

  constructor(options: LoopGuardOptions = {}) {
    this.nudgeAt = Math.max(2, Math.floor(options.nudgeAt ?? 3));
    this.stuckAt = Math.max(this.nudgeAt + 1, Math.floor(options.stuckAt ?? this.nudgeAt + 2));
  }

  /**
   * Records one action+state signature. Consecutive repeats count up; any change resets.
   * "nudged" fires once per run of repeats, "stuck" once the run reaches the stuck threshold
   * (and once only, until the signature changes or reset() is called after a hand-off).
   */
  observe(signature: string): { verdict: LoopVerdict; repeats: number } {
    if (signature !== this.signature) {
      this.signature = signature;
      this.repeats = 1;
      this.nudgedFor = undefined;
      this.stuckFiredFor = undefined;
      return { verdict: "ok", repeats: 1 };
    }
    this.repeats += 1;
    if (this.repeats >= this.stuckAt && this.stuckFiredFor !== signature) {
      this.stuckFiredFor = signature;
      return { verdict: "stuck", repeats: this.repeats };
    }
    if (this.repeats >= this.nudgeAt && this.nudgedFor !== signature) {
      this.nudgedFor = signature;
      return { verdict: "nudged", repeats: this.repeats };
    }
    return { verdict: "ok", repeats: this.repeats };
  }

  /** Clears the run (after a hand-off, progress may legitimately repeat an action). */
  reset(): void {
    this.signature = undefined;
    this.repeats = 0;
    this.nudgedFor = undefined;
    this.stuckFiredFor = undefined;
  }
}

/** A monotonic-enough wall clock for one cell: expiry is a pause, never a kill. */
export class WallClockCap {
  private startedAt: number;

  constructor(
    private readonly maxMs: number,
    startedAt?: number,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = startedAt ?? this.now();
  }

  check(): { expired: boolean; elapsedMs: number; remainingMs: number } {
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    return {
      expired: elapsedMs >= this.maxMs,
      elapsedMs,
      remainingMs: Math.max(0, this.maxMs - elapsedMs),
    };
  }

  /** Restarts the clock (after the handoff pause the cap grants another span). */
  reset(): void {
    this.startedAt = this.now();
  }
}

export function createWallClockCap(
  maxMs: number = DEFAULT_WALL_CLOCK_MS,
  now: () => number = Date.now,
): WallClockCap {
  return new WallClockCap(
    Math.max(60_000, Math.floor(maxMs) || DEFAULT_WALL_CLOCK_MS),
    undefined,
    now,
  );
}
