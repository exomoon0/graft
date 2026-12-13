// Unified wait records (p2 `waiting` pattern): one daemon table for every open wait —
// hand-offs, write approvals, watcher triggers, thread deliveries, extension dialogs —
// with one `signal()` delivery path and ordered hook stages
// (transform -> check -> claim -> observe). A wait registers with `open`, interested
// parties await `wait(id)`, and exactly one `signal` settles it: transform hooks may
// rewrite the outcome, check hooks may veto (the wait stays open), claim hooks mark the
// signal taken, and observe hooks run after delivery.

export type WaitKind =
  "handoff" | "write-approval" | "watcher-trigger" | "thread-delivery" | "extension-ui";

export type WaitHookStage = "transform" | "check" | "claim" | "observe";

export const WAIT_HOOK_STAGES: readonly WaitHookStage[] = [
  "transform",
  "check",
  "claim",
  "observe",
];

export interface WaitRecord {
  id: string;
  kind: WaitKind;
  /** What is being waited on (a tab, a routine, a chat, a dialog). */
  subjectId: string;
  createdAt: number;
  expiresAt?: number;
}

export interface WaitSignal<T = unknown> {
  record: WaitRecord;
  outcome: T;
}

/**
 * A hook at one stage. Transform hooks return a replacement outcome (undefined keeps it);
 * check hooks return false to veto the signal; claim/observe hooks are notifications.
 * A throwing transform/check/claim hook vetoes the signal (the wait stays open); a throwing
 * observe hook is swallowed because delivery already happened.
 */
export type WaitHook<T = unknown> = (
  signal: WaitSignal<T>,
) => T | false | void | Promise<T | false | void>;

export class WaitRegistry {
  private readonly records = new Map<string, WaitRecord>();
  private readonly waiters = new Map<string, Set<(signal: WaitSignal) => void>>();
  private readonly hooks: Record<WaitHookStage, WaitHook[]> = {
    transform: [],
    check: [],
    claim: [],
    observe: [],
  };

  /** Registers one open wait. Re-opening an id returns the existing record unchanged. */
  open(record: Omit<WaitRecord, "createdAt"> & { createdAt?: number }): WaitRecord {
    const existing = this.records.get(record.id);
    if (existing) return existing;
    const full: WaitRecord = { createdAt: Date.now(), ...record };
    this.records.set(full.id, full);
    return full;
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  get(id: string): WaitRecord | undefined {
    return this.records.get(id);
  }

  list(kind?: WaitKind): WaitRecord[] {
    return [...this.records.values()].filter(
      (record) => kind === undefined || record.kind === kind,
    );
  }

  /** Registers a stage hook; returns its remover. Stages run in WAIT_HOOK_STAGES order. */
  on(stage: WaitHookStage, hook: WaitHook): () => void {
    this.hooks[stage].push(hook);
    return () => {
      const at = this.hooks[stage].indexOf(hook);
      if (at >= 0) this.hooks[stage].splice(at, 1);
    };
  }

  /**
   * The one delivery path. Runs transform, check, claim, delivers to `wait` awaiters, then
   * observe. Returns false when the id is not waiting or a check vetoed/failed; the record
   * then stays open for a later signal. On success the record is removed before observe.
   */
  async signal(id: string, outcome: unknown): Promise<boolean> {
    const record = this.records.get(id);
    if (!record) return false;
    let current: WaitSignal = { record, outcome };
    try {
      const transformed = await this.runTransformHooks(current);
      if (transformed === null) return false;
      current = transformed;
      if (!(await this.runVetoHooks("check", current))) return false;
      if (!(await this.runVetoHooks("claim", current))) return false;
    } catch {
      return false;
    }
    this.records.delete(id);
    const waiting = this.waiters.get(id);
    this.waiters.delete(id);
    for (const resolve of waiting ?? []) resolve(current);
    for (const hook of this.hooks.observe) {
      try {
        await hook(current);
      } catch {
        // Delivery already happened; an observer must not rewrite history.
      }
    }
    return true;
  }

  /** Removes a wait without delivering; its awaiters reject. False when it was not waiting. */
  close(id: string, reason = "closed"): boolean {
    if (!this.records.delete(id)) return false;
    this.waiters.delete(id);
    for (const reject of this.rejecters(id)) reject(new Error(`wait ${id} ${reason}`));
    return true;
  }

  /** Transform hooks in order; null when any of them votes the signal down. */
  private async runTransformHooks(signal: WaitSignal): Promise<WaitSignal | null> {
    let current = signal;
    for (const hook of this.hooks.transform) {
      const replaced = await hook(current);
      if (replaced === false) return null;
      if (replaced !== undefined) current = { record: signal.record, outcome: replaced };
    }
    return current;
  }

  /** Check/claim hooks in order; false when any of them vetoes the signal. */
  private async runVetoHooks(stage: "check" | "claim", signal: WaitSignal): Promise<boolean> {
    for (const hook of this.hooks[stage]) if ((await hook(signal)) === false) return false;
    return true;
  }

  /**
   * Awaits one signal for an open wait. Rejects when the id is not waiting, when the optional
   * AbortSignal fires, or when `timeoutMs` passes; an abort/timeout leaves the record open.
   */
  wait<T = unknown>(
    id: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<WaitSignal<T>> {
    const record = this.records.get(id);
    if (!record) return Promise.reject(new Error(`not waiting: ${id}`));
    if (options.signal?.aborted) return Promise.reject(abortError());
    return new Promise<WaitSignal<T>>((resolve, reject) => {
      const settle = (finish: () => void) => {
        this.waiters.get(id)?.delete(deliver);
        const rejects = this.rejecterMap.get(id);
        rejects?.delete(fail);
        if (rejects && rejects.size === 0) this.rejecterMap.delete(id);
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        finish();
      };
      const deliver = (signal: WaitSignal) => settle(() => resolve(signal as WaitSignal<T>));
      const fail = (error: Error) => settle(() => reject(error));
      const onAbort = () => fail(abortError());
      const timer = options.timeoutMs
        ? setTimeout(() => fail(new Error(`wait ${id} timed out`)), options.timeoutMs)
        : undefined;
      let set = this.waiters.get(id);
      if (!set) this.waiters.set(id, (set = new Set()));
      set.add(deliver);
      let rejects = this.rejecterMap.get(id);
      if (!rejects) this.rejecterMap.set(id, (rejects = new Set()));
      rejects.add(fail);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private readonly rejecterMap = new Map<string, Set<(error: Error) => void>>();

  private rejecters(id: string): Set<(error: Error) => void> {
    const set = this.rejecterMap.get(id);
    this.rejecterMap.delete(id);
    return set ?? new Set();
  }
}

function abortError(): Error {
  const error = new Error("wait aborted");
  error.name = "AbortError";
  return error;
}
