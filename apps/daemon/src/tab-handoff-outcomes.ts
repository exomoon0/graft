// Per-session hand-off outcome tracker and waiter book.
// Timeout, closing the viewer, cancelling, revoking, or tapping Done ALWAYS records
// verificationRequired: true and approved: false so the waiting agent re-verifies page state.
// Terminal transitions lock atomically and wake waiters EXACTLY ONCE.
import {
  makeHandoffOutcome,
  type HandoffOutcome,
  type HandoffOutcomeReason,
} from "./handoff-focus.js";

export interface HandoffOutcomeTransition {
  outcome: HandoffOutcome;
  /** True only for the single caller that won the terminal transition. */
  transitioned: boolean;
}

export class HandoffOutcomeBook {
  private readonly outcomes = new Map<string, HandoffOutcome>();
  private readonly owners = new Map<string, string>();
  private readonly woken = new Set<string>();
  private readonly waiters = new Map<string, Set<(outcome: HandoffOutcome) => void>>();
  private nextRevision = 1;

  constructor(private readonly now: () => number = () => Date.now()) {}

  setOwner(id: string, ownerId: string | undefined): void {
    if (ownerId !== undefined) this.owners.set(id, ownerId);
  }

  ownerAllowed(id: string, ownerId: string | undefined): boolean {
    const expected = this.owners.get(id);
    if (expected === undefined) return true;
    return ownerId === expected;
  }

  recordTransition(id: string, reason: HandoffOutcomeReason): HandoffOutcomeTransition {
    const existing = this.outcomes.get(id);
    if (existing) return { outcome: existing, transitioned: false };
    const revision = this.nextRevision++;
    const outcome = makeHandoffOutcome(id, reason, this.now(), revision);
    this.outcomes.set(id, outcome);
    if (!this.woken.has(id)) {
      this.woken.add(id);
      const pending = this.waiters.get(id);
      if (pending) {
        this.waiters.delete(id);
        for (const wake of pending) wake(outcome);
      }
    }
    return { outcome, transitioned: true };
  }

  record(id: string, reason: HandoffOutcomeReason): HandoffOutcome {
    return this.recordTransition(id, reason).outcome;
  }

  has(id: string): boolean {
    return this.outcomes.has(id);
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
