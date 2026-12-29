// Per-session hand-off outcome tracker and waiter book.
// Timeout, closing the viewer, revoking, or tapping Done ALWAYS records
// verificationRequired: true and approved: false so the waiting agent re-verifies page state.
import {
  makeHandoffOutcome,
  type HandoffOutcome,
  type HandoffOutcomeReason,
} from "./handoff-focus.js";

export class HandoffOutcomeBook {
  private readonly outcomes = new Map<string, HandoffOutcome>();
  private readonly waiters = new Map<string, Set<(outcome: HandoffOutcome) => void>>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  record(id: string, reason: HandoffOutcomeReason): HandoffOutcome {
    const existing = this.outcomes.get(id);
    if (existing) return existing;
    const outcome = makeHandoffOutcome(id, reason, this.now());
    this.outcomes.set(id, outcome);
    const pending = this.waiters.get(id);
    if (pending) {
      this.waiters.delete(id);
      for (const wake of pending) wake(outcome);
    }
    return outcome;
  }

  get(id: string): HandoffOutcome | undefined {
    return this.outcomes.get(id);
  }

  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<HandoffOutcome | undefined> {
    const existing = this.outcomes.get(id);
    if (existing) return Promise.resolve(existing);
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: HandoffOutcome | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.waiters.get(id);
        if (set) {
          set.delete(onOutcome);
          if (!set.size) this.waiters.delete(id);
        }
        resolve(outcome);
      };
      const onOutcome = (outcome: HandoffOutcome) => finish(outcome);
      const onAbort = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      let set = this.waiters.get(id);
      if (!set) this.waiters.set(id, (set = new Set()));
      set.add(onOutcome);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
