// The sign-in headers a site's own code adds to its API calls (Authorization, CSRF tokens, API
// keys, and the plain flags modern single-page apps require such as x-requested-with), as
// last seen in recorded tabs, per origin. A site API call made from that site's page can then
// carry the header the site itself just sent, when the site keeps the value in memory where no
// recipe can read it. Memory only: never saved or learned, and not part of the documented
// browser-code API (only site-to-api's page transport asks for it). chrome.storage.session keeps
// a copy across MV3 service-worker restarts in memory only (closed to pages, cleared on close).

/** A value a recording already hid: never the real header, so it never replaces one. */
import { isLiveHeader } from "@browserkit/site-mapper/session-headers";

const HIDDEN = /<redacted>|graft-sealed:|^\[(set|redacted|masked|hidden|empty|unset|session)\]$/i;
const FRESH_MS = 30 * 60_000;
const MAX_ORIGINS = 200;
const STORE_KEY = "graft-session-headers";

const seen = new Map<string, { headers: Record<string, string>; at: number }>();

function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

interface StorageArea {
  get?: (key: string) => Promise<Record<string, unknown> | undefined>;
  set?: (items: Record<string, unknown>) => Promise<void>;
}

function sessionStore(): StorageArea | undefined {
  return (globalThis as { chrome?: { storage?: { session?: StorageArea } } }).chrome?.storage
    ?.session;
}

let loaded: Promise<void> | undefined;

function prune(now = Date.now()): void {
  for (const [origin, item] of seen) if (now - item.at > FRESH_MS) seen.delete(origin);
  while (seen.size > MAX_ORIGINS) seen.delete(seen.keys().next().value as string);
}

function validHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "string" || !raw || HIDDEN.test(raw) || !isLiveHeader(name)) continue;
    out[name.toLowerCase()] = raw;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Restores the in-memory header cache from chrome.storage.session after a worker restart. */
export function loadSessionHeaders(): Promise<void> {
  if (loaded) return loaded;
  loaded = (async () => {
    const store = sessionStore();
    if (typeof store?.get !== "function") return;
    const saved = await store.get(STORE_KEY).catch(() => undefined);
    const rows = saved?.[STORE_KEY];
    if (!Array.isArray(rows)) return;
    const now = Date.now();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const item = row as { origin?: unknown; headers?: unknown; at?: unknown };
      const origin = typeof item.origin === "string" ? originOf(item.origin) : undefined;
      const headers = validHeaders(item.headers);
      const at = Number(item.at);
      if (!origin || !headers || !Number.isFinite(at) || now - at > FRESH_MS) continue;
      const current = seen.get(origin);
      if (!current) seen.set(origin, { headers, at });
      else seen.set(origin, { headers: { ...headers, ...current.headers }, at: current.at });
    }
    prune(now);
  })();
  return loaded;
}

function persistSessionHeaders(): void {
  void loadSessionHeaders()
    .then(() => {
      const store = sessionStore();
      if (typeof store?.set !== "function") return undefined;
      prune();
      const rows = [...seen.entries()].map(([origin, item]) => ({
        origin,
        headers: item.headers,
        at: item.at,
      }));
      return store.set({ [STORE_KEY]: rows }).catch(() => undefined);
    })
    .catch(() => undefined);
}

/** Notes the sign-in headers of one request the site sent. */
export function rememberSessionHeaders(url: string, headers: Record<string, string>): void {
  const origin = originOf(url);
  if (!origin) return;
  const found = Object.entries(headers)
    .filter(([name, value]) => isLiveHeader(name) && value && !HIDDEN.test(value))
    .map(([name, value]) => [name.toLowerCase(), value] as const);
  if (!found.length) return;
  const known = seen.get(origin)?.headers ?? {};
  const changed = found.some(([name, value]) => known[name] !== value);
  seen.delete(origin);
  seen.set(origin, {
    headers: { ...known, ...Object.fromEntries(found) },
    at: Date.now(),
  });
  if (seen.size > MAX_ORIGINS) seen.delete(seen.keys().next().value as string);
  if (changed) persistSessionHeaders();
}

/** www./api./m. hosts share one sign-in header set with their bare site. */
function headerHost(host: string): string {
  return host.toLowerCase().replace(/^(www|api|mobile|m)\./, "");
}

/** The sign-in headers the site sent to `url`'s origin in the last half hour, if any. */
export function sessionHeadersFor(url: string): Record<string, string> {
  const origin = originOf(url);
  if (!origin) return {};
  prune();
  const hit = seen.get(origin);
  if (hit) return { ...hit.headers };
  // GraphQL and API calls often live on api.<site> while the page itself is <site> (or www.):
  // borrow the same site's live headers when the exact origin has not been seen yet.
  let targetHost: string;
  try {
    targetHost = new URL(origin).hostname;
  } catch {
    return {};
  }
  for (const [storedOrigin, item] of [...seen.entries()].reverse()) {
    try {
      const storedHost = new URL(storedOrigin).hostname;
      if (headerHost(storedHost) !== headerHost(targetHost)) continue;
      return { ...item.headers };
    } catch {
      continue;
    }
  }
  return {};
}
