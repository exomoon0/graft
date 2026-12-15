// A soft block is a signal to stop, not a request that failed once. The incident log remembers
// which host answered with a bot wall, a CAPTCHA or a throttle, for how long, so the next fetch to
// it fails at once with the same code instead of sending another request that extends the block.
import {
  PortalBlockError,
  portalHandoffHint,
  type SoftBlock,
  type SoftBlockCode,
} from "./portal-challenge.js";

export interface PortalIncident {
  kind: SoftBlockCode;
  host: string;
  at: number;
  /** When this host may be tried again. */
  until: number;
  reason: string;
  vendor?: string;
}

const DEFAULT_COOLDOWN_MS: Record<SoftBlockCode, number> = {
  CAPTCHA_REQUIRED: 5 * 60_000,
  WAF_CHALLENGE: 2 * 60_000,
  RATE_LIMITED: 60_000,
  PROXY_ERROR: 15_000,
};

const MAX_PER_HOST = 20;
const MAX_HOSTS = 200;

/** `https://a.b/c` as `a.b`; a full URL, a host or a bare string all work. */
export function hostOf(value: string): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).hostname.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

export class HostIncidentLog {
  private readonly incidents = new Map<string, PortalIncident[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records a block for its host and returns the cooldown it starts. */
  note(block: SoftBlock, host: string, at = this.now()): PortalIncident {
    const clean = hostOf(host);
    const cooldown = Math.min(
      Math.max(block.retryAfterMs ?? 0, DEFAULT_COOLDOWN_MS[block.code]),
      3_600_000,
    );
    const incident: PortalIncident = {
      kind: block.code,
      host: clean,
      at,
      until: at + cooldown,
      reason: block.reason,
      ...(block.vendor ? { vendor: block.vendor } : {}),
    };
    const list = (this.incidents.get(clean) ?? []).filter((item) => item.until > at);
    list.push(incident);
    this.incidents.set(clean, list.slice(-MAX_PER_HOST));
    if (this.incidents.size > MAX_HOSTS)
      for (const key of this.incidents.keys()) {
        this.incidents.delete(key);
        if (this.incidents.size <= MAX_HOSTS) break;
      }
    return incident;
  }

  /** How long this host is still cooling down; 0 when it is clear. */
  remaining(host: string, at = this.now()): number {
    const clean = hostOf(host);
    const list = (this.incidents.get(clean) ?? []).filter((item) => item.until > at);
    if (!list.length) {
      this.incidents.delete(clean);
      return 0;
    }
    this.incidents.set(clean, list);
    return Math.max(...list.map((item) => item.until - at));
  }

  /** The latest incident for a host, when one is still in force. */
  current(host: string, at = this.now()): PortalIncident | undefined {
    const clean = hostOf(host);
    return (this.incidents.get(clean) ?? [])
      .filter((item) => item.until > at)
      .sort((left, right) => right.at - left.at)[0];
  }

  /** Fails at once while the host cools down, naming the check that must clear first. */
  assertClear(host: string, at = this.now()): void {
    const incident = this.current(host, at);
    if (!incident) return;
    const seconds = Math.max(1, Math.ceil((incident.until - at) / 1000));
    throw new PortalBlockError({
      code: incident.kind,
      reason:
        `${incident.host} is cooling down for ${seconds}s after ${incident.kind.toLowerCase().replace(/_/g, " ")}; ` +
        `sending another request now only extends the block`,
      retryable: false,
      retryAfterMs: incident.until - at,
      ...(incident.vendor ? { vendor: incident.vendor } : {}),
    });
  }

  /** Every incident still in force, newest first; optionally for one host. */
  list(host?: string, at = this.now()): PortalIncident[] {
    const clean = host === undefined ? undefined : hostOf(host);
    const out: PortalIncident[] = [];
    for (const [key, list] of this.incidents)
      if (clean === undefined || key === clean) out.push(...list.filter((item) => item.until > at));
    return out.sort((left, right) => right.at - left.at);
  }

  /** The hand-off or wait a caller should surface for a host's incident. */
  hint(host: string, at = this.now()): string {
    const incident = this.current(host, at);
    if (!incident) return "";
    return portalHandoffHint({
      code: incident.kind,
      reason: incident.reason,
      retryable: false,
      ...(incident.until - at > 0 ? { retryAfterMs: incident.until - at } : {}),
    });
  }

  /** Drops one host's incidents (a cleared check), keeping every other host's cooldown. */
  forget(host: string): boolean {
    return this.incidents.delete(hostOf(host));
  }

  /**
   * The incidents still in force as plain data, for the machine-side persisted cooldown store
   * (cooldowns.json) to keep across restarts. restore() is its mirror; expired entries drop.
   */
  snapshot(at = this.now()): PortalIncident[] {
    return this.list(undefined, at).map((incident) => ({ ...incident }));
  }

  /** Loads a snapshot (from snapshot(), or the persisted store's shape) back into the log. */
  restore(incidents: readonly PortalIncident[], at = this.now()): void {
    for (const incident of incidents) {
      if (!incident || typeof incident.host !== "string" || typeof incident.until !== "number")
        continue;
      if (incident.until <= at) continue;
      const clean = hostOf(incident.host);
      const list = (this.incidents.get(clean) ?? []).filter((item) => item.until > at);
      list.push({ ...incident, host: clean });
      this.incidents.set(clean, list.slice(-MAX_PER_HOST));
    }
  }

  reset(): void {
    this.incidents.clear();
  }
}

/** The engine-wide log, so all fetches in this session share one cooldown. */
export const hostIncidents = new HostIncidentLog();
