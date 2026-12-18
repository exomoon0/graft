import { originRateLimiter } from "./origin-rate-limit.js";

// Per-domain pacing across sessions: when many workers open tabs on one site at once, a
// different session's open waits a beat so the site (and the one browser) is not hit by twenty
// simultaneous navigations. The same session is never paced against itself — its own parallel
// opens are already its own concurrency choice. One knob, clamped; 0 turns pacing off.

export const DEFAULT_DOMAIN_PACE_MS = 250;
export const MAX_DOMAIN_PACE_MS = 10_000;
const PRUNE_AFTER_MS = 60_000;
const PRUNE_AT = 256;

interface LastOpen {
  chatId: string;
  at: number;
}

export class DomainPacer {
  private paceMs: number;
  private readonly lastByHost = new Map<string, LastOpen>();

  constructor(
    paceMs: number = DEFAULT_DOMAIN_PACE_MS,
    private readonly now: () => number = Date.now,
  ) {
    this.paceMs = clampPace(paceMs);
  }

  get pace(): number {
    return this.paceMs;
  }

  setPaceMs(ms: number): number {
    this.paceMs = clampPace(ms);
    return this.paceMs;
  }

  /**
   * Reserves this open's slot for its host and returns how long to wait first: 0 for the
   * session that opened last (and for a host nobody else is using), otherwise the remaining
   * part of the pacing window since that other session's open.
   */
  reserve(host: string, chatId: string): number {
    if (!host || this.paceMs <= 0) return 0;
    const now = this.now();
    this.prune(now);
    const last = this.lastByHost.get(host);
    const wait = last && last.chatId !== chatId ? Math.max(0, last.at + this.paceMs - now) : 0;
    this.lastByHost.set(host, { chatId, at: now + wait });
    return wait;
  }

  /** Waits out this open's reserved slot (see reserve), and the shared origin rate limit when a URL is given. */
  async acquire(host: string, chatId: string, url?: string): Promise<void> {
    if (url) await originRateLimiter()?.acquire(url);
    const wait = this.reserve(host, chatId);
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
  }

  /** Drops a finished session's pacing memory, so its last open does not pace the next worker. */
  forget(chatId: string): void {
    for (const [host, last] of this.lastByHost)
      if (last.chatId === chatId) this.lastByHost.delete(host);
  }

  private prune(now: number): void {
    if (this.lastByHost.size < PRUNE_AT) return;
    for (const [host, last] of this.lastByHost)
      if (now - last.at > PRUNE_AFTER_MS) this.lastByHost.delete(host);
  }
}

export function clampPace(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_DOMAIN_PACE_MS;
  return Math.max(0, Math.min(MAX_DOMAIN_PACE_MS, Math.floor(ms)));
}

/** The pacing key for a URL: its hostname, or "" when it has none (never paced). */
export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
