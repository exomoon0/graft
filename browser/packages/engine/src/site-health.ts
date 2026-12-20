// Raw observed per-site request counters from the low-level browser execution boundary
// (browser.fetch and page.request/pageCall). These are facts only: no retry policy, no
// alerting, no memory and no UI. `graft status` and `graft doctor` read the snapshot.

export interface SiteHealthCounter {
  site: string;
  samples: number;
  successCount: number;
  rateLimitCount: number;
  errorCount: number;
  medianLatencyMs: number;
  /** Requests blocked by the local ad/tracker blocker for this site (omitted when zero). */
  blockedCount?: number;
}

interface Observation {
  at: number;
  ok: boolean;
  rateLimited: boolean;
  latencyMs: number;
}

export const SITE_HEALTH_WINDOW = 100;
const MAX_SITES = 100;

const observations = new Map<string, Observation[]>();
const blocked = new Map<string, number>();

/** The site key for a URL: lower-case host, no www, loopback keeps its port. */
export function siteHealthKey(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const bare = host.replace(/^\[|\]$/g, "");
    const loopback =
      bare === "localhost" || bare === "127.0.0.1" || bare === "::1" || bare.startsWith("127.");
    return loopback && parsed.port ? parsed.host.toLowerCase() : host;
  } catch {
    return undefined;
  }
}

function classify(status: number | null | undefined): { ok: boolean; rateLimited: boolean } {
  if (typeof status !== "number" || !Number.isFinite(status))
    return { ok: false, rateLimited: false };
  if (status === 429) return { ok: false, rateLimited: true };
  return { ok: status >= 200 && status < 300, rateLimited: false };
}

/** Record one observed request outcome. A missing/0 status is an error. */
export function recordSiteHealth(input: {
  url: string;
  status?: number | null;
  latencyMs?: number;
  at?: number;
}): void {
  const site = siteHealthKey(input.url);
  if (!site) return;
  const status = typeof input.status === "number" ? input.status : null;
  const { ok, rateLimited } = classify(status);
  const latencyMs =
    typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs)
      ? Math.max(0, Math.round(input.latencyMs))
      : 0;
  const observation: Observation = { at: input.at ?? Date.now(), ok, rateLimited, latencyMs };
  let list = observations.get(site);
  if (!list) {
    list = [];
    observations.set(site, list);
    if (observations.size > MAX_SITES) {
      const oldest = observations.keys().next().value as string | undefined;
      if (oldest !== undefined) observations.delete(oldest);
    }
  }
  list.push(observation);
  if (list.length > SITE_HEALTH_WINDOW) list.splice(0, list.length - SITE_HEALTH_WINDOW);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return Math.round(value);
}

/** Count one request the local ad/tracker blocker stopped for a page's site. */
export function recordBlockedRequest(input: { url: string; count?: number }): void {
  const site = siteHealthKey(input.url);
  if (!site) return;
  const delta =
    typeof input.count === "number" && Number.isFinite(input.count) && input.count > 0
      ? Math.floor(input.count)
      : 1;
  blocked.set(site, (blocked.get(site) ?? 0) + delta);
  if (blocked.size > MAX_SITES) {
    const oldest = blocked.keys().next().value as string | undefined;
    if (oldest !== undefined) blocked.delete(oldest);
  }
}

/** Snapshot of blocked request counts per site, sorted by site. */
export function siteBlockedSnapshot(): { site: string; blockedCount: number }[] {
  return [...blocked.entries()]
    .map(([site, blockedCount]) => ({ site, blockedCount }))
    .sort((left, right) => left.site.localeCompare(right.site));
}

/** Snapshot of every observed site, sorted by site, bounded to the recent window per site. */
export function siteHealthSnapshot(): SiteHealthCounter[] {
  const sites = new Set([...observations.keys(), ...blocked.keys()]);
  return [...sites]
    .map((site) => {
      const list = observations.get(site) ?? [];
      const blockedCount = blocked.get(site) ?? 0;
      return {
        site,
        samples: list.length,
        successCount: list.filter((item) => item.ok).length,
        rateLimitCount: list.filter((item) => item.rateLimited).length,
        errorCount: list.filter((item) => !item.ok && !item.rateLimited).length,
        medianLatencyMs: median(list.map((item) => item.latencyMs)),
        ...(blockedCount > 0 ? { blockedCount } : {}),
      };
    })
    .sort((left, right) => left.site.localeCompare(right.site));
}

/** Tests only: clear all observed counters. */
export function resetSiteHealth(): void {
  observations.clear();
  blocked.clear();
}
