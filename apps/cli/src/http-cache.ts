import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// An ordinary local HTTP response cache: GET replies kept in one small JSON file under the
// data directory, served fresh within their TTL, revalidated with ETag/304 once stale, and
// dropped for a whole origin when a write to that origin succeeds. Conservative by design:
// only 200s without Set-Cookie (or no-store/private, or identity Vary) are stored, the file
// is bounded in both entries and bytes, callers opt in — nothing is cached unless they ask —
// and account-bearing callers scope every key by browser identity (see cacheKeyFor).

export interface HttpCacheEntryInput {
  key: string;
  url: string;
  host: string;
  status: number;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
  etag?: string;
}

export interface HttpCacheEntry extends HttpCacheEntryInput {
  storedAt: number;
  expiresAt: number;
}

/** The interface the auth proxy needs; FileHttpCache is the shipped implementation. */
export interface HttpResponseCache {
  getFresh(key: string): Promise<HttpCacheEntry | undefined>;
  getStale(key: string): Promise<HttpCacheEntry | undefined>;
  set(entry: HttpCacheEntryInput): Promise<boolean>;
  refresh(key: string, headers?: Record<string, string | string[]>): Promise<void>;
  invalidateOrigin(origin: string): Promise<number>;
}

/**
 * The cache key for one request. `scope` is the account/browser identity the reply was
 * fetched as: two accounts on the same endpoint never share an entry, and a reconnected
 * account (new identity, same name) starts cold. Without a scope this is the legacy
 * unscoped key, which account-bearing callers must not use.
 */
export function cacheKeyFor(method: string, url: string, scope?: string): string {
  const base = `${method.toUpperCase()} ${url}`;
  if (!scope) return base;
  const scopeHash = createHash("sha256").update(scope).digest("hex").slice(0, 32);
  return `${scopeHash} ${base}`;
}

/** The origin (scheme://host:port) cache invalidation works by, or "" for an unparsable URL. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function headerValue(headers: Record<string, string | string[]> | undefined, name: string): string {
  if (!headers) return "";
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name) return Array.isArray(value) ? value.join(", ") : value;
  return "";
}

export function etagOf(headers: Record<string, string | string[]> | undefined): string {
  return headerValue(headers, "etag").trim();
}

/**
 * Only plain 200 replies that carry no per-user state cache: no Set-Cookie, no
 * no-store/private, and no Vary on * or on request identity headers (Authorization,
 * Cookie) — a reply that varies by caller identity is never shared.
 */
export function cacheableResponse(
  status: number,
  headers: Record<string, string | string[]> | undefined,
): boolean {
  if (status !== 200) return false;
  if (headerValue(headers, "set-cookie")) return false;
  const control = headerValue(headers, "cache-control").toLowerCase();
  if (control.includes("no-store") || control.includes("private")) return false;
  const vary = headerValue(headers, "vary")
    .toLowerCase()
    .split(",")
    .map((part) => part.trim());
  return !vary.includes("*") && !vary.includes("authorization") && !vary.includes("cookie");
}

/** TTL from Cache-Control max-age when present, else the caller's default; no-store is 0. */
export function ttlMsFor(
  headers: Record<string, string | string[]> | undefined,
  defaultTtlMs: number,
): number {
  const control = headerValue(headers, "cache-control").toLowerCase();
  if (control.includes("no-store")) return 0;
  const match = /max-age\s*=\s*(\d+)/.exec(control);
  if (match) return Number(match[1]) * 1000;
  return defaultTtlMs;
}

export interface FileHttpCacheOptions {
  filePath: string;
  now?: () => number;
  maxEntries?: number;
  maxBytes?: number;
  defaultTtlMs?: number;
}

interface CacheFile {
  entries?: HttpCacheEntry[];
}

function bodyBytes(entry: HttpCacheEntry): number {
  return Buffer.from(entry.bodyBase64, "base64").length;
}

/** A JSON-file response cache. Reads hit memory after the first load, so repeats are fast. */
export class FileHttpCache implements HttpResponseCache {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private entries: Map<string, HttpCacheEntry> | undefined;
  private loading: Promise<Map<string, HttpCacheEntry>> | undefined;

  constructor(private readonly options: FileHttpCacheOptions) {
    this.now = options.now ?? Date.now;
    this.maxEntries = options.maxEntries ?? 500;
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    this.defaultTtlMs = options.defaultTtlMs ?? 60_000;
  }

  async getFresh(key: string): Promise<HttpCacheEntry | undefined> {
    const entry = (await this.load()).get(key);
    return entry && entry.expiresAt > this.now() ? entry : undefined;
  }

  async getStale(key: string): Promise<HttpCacheEntry | undefined> {
    return (await this.load()).get(key);
  }

  /** Stores a reply when it fits the bounds; returns whether it was stored. */
  async set(input: HttpCacheEntryInput): Promise<boolean> {
    const at = this.now();
    const entry: HttpCacheEntry = {
      ...input,
      storedAt: at,
      expiresAt: at + ttlMsFor(input.headers, this.defaultTtlMs),
    };
    if (bodyBytes(entry) > this.maxBytes) return false;
    const entries = await this.load();
    entries.set(entry.key, entry);
    this.evict(entries, entry.key);
    await this.persist(entries);
    return true;
  }

  /** A 304 revalidation: same body, fresh expiry (from the 304's own max-age when it has one). */
  async refresh(key: string, headers?: Record<string, string | string[]>): Promise<void> {
    const entries = await this.load();
    const entry = entries.get(key);
    if (!entry) return;
    const at = this.now();
    const ttl = headers ? ttlMsFor(headers, this.defaultTtlMs) : this.defaultTtlMs;
    const etag = headers ? etagOf(headers) : "";
    entries.set(key, {
      ...entry,
      storedAt: at,
      expiresAt: at + (ttl > 0 ? ttl : this.defaultTtlMs),
      ...(etag ? { etag } : {}),
    });
    await this.persist(entries);
  }

  /** Drops every entry for one origin (scheme://host:port); returns how many went. */
  async invalidateOrigin(origin: string): Promise<number> {
    if (!origin) return 0;
    const entries = await this.load();
    let removed = 0;
    for (const [key, entry] of [...entries])
      if (originOf(entry.url) === origin) {
        entries.delete(key);
        removed++;
      }
    if (removed) await this.persist(entries);
    return removed;
  }

  async size(): Promise<number> {
    return (await this.load()).size;
  }

  private evict(entries: Map<string, HttpCacheEntry>, keepKey: string): void {
    const total = (): number => [...entries.values()].reduce((sum, e) => sum + bodyBytes(e), 0);
    while (entries.size > this.maxEntries || total() > this.maxBytes) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of entries) {
        if (key === keepKey) continue;
        if (entry.storedAt < oldestAt) {
          oldestAt = entry.storedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) return;
      entries.delete(oldestKey);
    }
  }

  private load(): Promise<Map<string, HttpCacheEntry>> {
    this.loading ??= (async () => {
      try {
        const parsed = JSON.parse(await readFile(this.options.filePath, "utf8")) as CacheFile;
        this.entries = new Map((parsed.entries ?? []).map((entry) => [entry.key, entry]));
      } catch {
        this.entries = new Map();
      }
      return this.entries;
    })();
    return this.loading;
  }

  private async persist(entries: Map<string, HttpCacheEntry>): Promise<void> {
    const path = this.options.filePath;
    await mkdir(dirname(path), { recursive: true });
    const body: CacheFile = { entries: [...entries.values()] };
    await writeFile(path + ".tmp", JSON.stringify(body));
    await rename(path + ".tmp", path);
  }
}
