// Hand-off ticket and pause-gate state, split out of tab-handoff.ts (which carries the relay
// itself) so the pure per-tab state machines live in one small module with no relay deps.
import { randomBytes } from "node:crypto";

export interface HandoffTicket {
  token: string;
  sessionId: string;
  targetKey: string;
  expiresAt: number;
}

/**
 * Short-lived single-use upgrade tickets. A ticket is spent by deleting it in the same
 * synchronous step that checks it, so a second upgrade with the same token always loses.
 */
export class HandoffTokenStore {
  private readonly tickets = new Map<string, HandoffTicket>();
  constructor(private readonly now: () => number = () => Date.now()) {}
  issue(sessionId: string, targetKey: string, ttlMs: number): HandoffTicket {
    const ticket: HandoffTicket = {
      token: randomBytes(32).toString("base64url"),
      sessionId,
      targetKey,
      expiresAt: this.now() + Math.max(0, ttlMs),
    };
    this.tickets.set(ticket.token, ticket);
    return ticket;
  }
  /** Non-spending validity check (serving the viewer page). Expired tickets read as gone. */
  peek(token: string): HandoffTicket | undefined {
    const ticket = this.tickets.get(token);
    if (!ticket) return undefined;
    if (this.expired(ticket)) {
      this.tickets.delete(token);
      return undefined;
    }
    return ticket;
  }
  /** Spends the ticket atomically: the first caller wins, every later caller gets undefined. */
  consume(token: string): HandoffTicket | undefined {
    const ticket = this.tickets.get(token);
    if (!ticket) return undefined;
    this.tickets.delete(token);
    return this.expired(ticket) ? undefined : ticket;
  }
  revoke(token: string): boolean {
    return this.tickets.delete(token);
  }
  /** Drops every unspent ticket for one tab; returns how many. */
  revokeTarget(targetKey: string): number {
    let removed = 0;
    for (const [token, ticket] of this.tickets)
      if (ticket.targetKey === targetKey && this.tickets.delete(token)) removed += 1;
    return removed;
  }
  /** Drops expired tickets; returns how many. */
  sweep(): number {
    let removed = 0;
    for (const [token, ticket] of this.tickets)
      if (this.expired(ticket) && this.tickets.delete(token)) removed += 1;
    return removed;
  }
  get size(): number {
    return this.tickets.size;
  }
  private expired(ticket: HandoffTicket): boolean {
    return this.now() >= ticket.expiresAt;
  }
}
export type HandoffGateState =
  "running" | "awaiting-viewer" | "live" | "reconnecting" | "browser-disconnected";
/** Per-tab pause gate: while a tab is not `running`, agent dispatch on it waits or refuses. */
export class HandoffPauseGate {
  private readonly states = new Map<string, HandoffGateState>();
  private readonly waiters = new Map<string, Set<() => void>>();
  state(key: string): HandoffGateState {
    return this.states.get(key) ?? "running";
  }
  isPaused(key: string): boolean {
    return this.state(key) !== "running";
  }
  pausedKeys(): string[] {
    return [...this.states.keys()];
  }
  /** running -> awaiting-viewer. False when the tab is already handed off. */
  begin(key: string): boolean {
    if (this.isPaused(key)) return false;
    this.states.set(key, "awaiting-viewer");
    return true;
  }
  viewerConnected(key: string): void {
    const state = this.state(key);
    if (state === "awaiting-viewer" || state === "reconnecting") this.states.set(key, "live");
  }
  /** The viewer socket dropped inside its reconnect grace window: the agent stays paused. */
  viewerDisconnected(key: string): void {
    if (this.state(key) === "live") this.states.set(key, "reconnecting");
  }
  browserDisconnected(key: string): void {
    const state = this.state(key);
    if (state === "awaiting-viewer" || state === "live" || state === "reconnecting")
      this.states.set(key, "browser-disconnected");
  }
  browserReconnected(key: string, viewerAttached: boolean): void {
    if (this.state(key) === "browser-disconnected")
      this.states.set(key, viewerAttached ? "live" : "awaiting-viewer");
  }
  /** Any paused state -> running; held dispatch resumes now. */
  resume(key: string): void {
    this.states.delete(key);
    const waiters = this.waiters.get(key);
    if (!waiters) return;
    this.waiters.delete(key);
    for (const done of waiters) done();
  }
  /** Resolves true when the tab resumed within the budget, false on timeout or abort. */
  waitResumed(key: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.isPaused(key)) return Promise.resolve(true);
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (resumed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const waiters = this.waiters.get(key);
        if (waiters) {
          waiters.delete(wake);
          if (!waiters.size) this.waiters.delete(key);
        }
        resolve(resumed);
      };
      const wake = () => finish(true);
      const onAbort = () => finish(false);
      // Not unref'd: a lone held dispatch must keep the loop (and its test) alive to its budget.
      const timer = setTimeout(() => finish(false), timeoutMs);
      let waiters = this.waiters.get(key);
      if (!waiters) this.waiters.set(key, (waiters = new Set()));
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
