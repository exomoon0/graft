import type Database from "better-sqlite3";
import { dirname, resolve } from "node:path";
import { ensurePrivateDir } from "./fs-util.js";
import {
  CACHEABLE_STATUS,
  DEFAULT_MAX_BYTES,
  buildResponse,
  cacheKeyFor,
  headerValue,
  isCorruptionError,
  maxAgeMs,
  openDatabase,
  parseCacheControl,
  quarantineDatabase,
  requestHeadersToRecord,
  responseHeaderRecord,
  rowToEntry,
  staleWhileRevalidateMs,
  tightenPermissions,
  varyKeyFor,
  type CacheRow,
  type ParsedEntry,
} from "./http-cache-util.js";
import { defaultHttpCachePath } from "./paths.js";

function withDefault<T>(value: T | null | undefined, fallback: T): T {
  return value ?? fallback;
}

function openCache(path: string): {
  db: Database.Database;
  recovered: boolean;
  backupPath: string | null;
} {
  try {
    return { db: openDatabase(path), recovered: false, backupPath: null };
  } catch (error) {
    if (path === ":memory:" || !isCorruptionError(error)) throw error;
    const backupPath = quarantineDatabase(path);
    return { db: openDatabase(path), recovered: true, backupPath };
  }
}

export interface CachedFetchInit extends RequestInit {
  /** Ignore a fresh copy and go to the network. */
  forceRefresh?: boolean;
  /** Serve a stale copy when the network fails. Defaults to true. */
  allowStaleOnError?: boolean;
}

export interface CachedFetchResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
  fromCache: boolean;
  revalidated: boolean;
  stale: boolean;
  stored: boolean;
  warning?: string;
  fetchedAt: number;
  ageMs: number;
  text(): string;
  json<T = unknown>(): T;
}

export interface HttpCacheOptions {
  /** SQLite file. `:memory:` is accepted for tests. */
  path?: string;
  /** Bounded number of live entries. Defaults to 10 000. */
  maxEntries?: number;
  /** Bounded total body bytes. Defaults to 64 MiB; 0 disables the byte cap. */
  maxBytes?: number;
  /** Freshness when the response carries no explicit lifetime. Defaults to 0. */
  defaultTtlMs?: number;
  /** How long a stale entry is retained for revalidation. Defaults to 1 hour. */
  staleRetentionMs?: number;
  /** Cache responses sent with an Authorization request header. Defaults to false. */
  cacheAuthorized?: boolean;
  /** Cache responses that carry Set-Cookie. Defaults to false. */
  cacheSetCookie?: boolean;
  clock?: () => number;
  fetchImpl?: typeof fetch;
}

export interface CachedEntryInfo {
  url: string;
  method: string;
  status: number;
  createdAt: number;
  staleAt: number;
  deleteAt: number;
  ageMs: number;
  stale: boolean;
  expired: boolean;
  bytes: number;
  etag: string | null;
  vary: string[];
}

export interface HttpCacheStats {
  path: string;
  entries: number;
  fresh: number;
  stale: number;
  expired: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
}

/** SQLite-backed HTTP response cache with ETag revalidation, Vary support, and corruption recovery. */
export class HttpCache {
  readonly path: string;
  readonly recoveredFromCorruption: boolean;
  readonly corruptBackupPath: string | null;
  private readonly db: Database.Database;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private readonly staleRetentionMs: number;
  private readonly cacheAuthorized: boolean;
  private readonly cacheSetCookie: boolean;
  private readonly clock: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly inflight = new Map<string, Promise<void>>();
  private closed = false;

  constructor(options: HttpCacheOptions = {}) {
    this.path = withDefault(options.path, defaultHttpCachePath());
    if (this.path !== ":memory:") ensurePrivateDir(dirname(resolve(this.path)));
    this.maxEntries = Math.max(1, withDefault(options.maxEntries, 10_000));
    this.maxBytes = Math.max(0, Math.floor(withDefault(options.maxBytes, DEFAULT_MAX_BYTES)));
    this.defaultTtlMs = Math.max(0, withDefault(options.defaultTtlMs, 0));
    this.staleRetentionMs = Math.max(0, withDefault(options.staleRetentionMs, 60 * 60_000));
    this.cacheAuthorized = withDefault(options.cacheAuthorized, false);
    this.cacheSetCookie = withDefault(options.cacheSetCookie, false);
    this.clock = withDefault(options.clock, () => Date.now());
    this.fetchImpl = withDefault(options.fetchImpl, fetch);
    const opened = openCache(this.path);
    this.db = opened.db;
    this.recoveredFromCorruption = opened.recovered;
    this.corruptBackupPath = opened.backupPath;
    tightenPermissions(this.path);
  }

  stats(now = this.clock()): HttpCacheStats {
    const rows = this.db
      .prepare(
        "SELECT status, created_at, stale_at, delete_at, LENGTH(body) AS bytes FROM http_cache",
      )
      .all() as Array<{ created_at: number; stale_at: number; delete_at: number; bytes: number }>;
    let bytes = 0;
    let fresh = 0;
    let stale = 0;
    let expired = 0;
    for (const row of rows) {
      bytes += Number(row.bytes ?? 0);
      if (row.delete_at <= now) expired += 1;
      else if (row.stale_at > now) fresh += 1;
      else stale += 1;
    }
    return {
      path: this.path,
      entries: rows.length,
      fresh,
      stale,
      expired,
      bytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
    };
  }

  /** List cached entries, optionally for one URL. */
  entries(options: { url?: string; limit?: number } = {}): CachedEntryInfo[] {
    const now = this.clock();
    const rows = (options.url
      ? this.db
          .prepare("SELECT * FROM http_cache WHERE url = ? ORDER BY created_at DESC LIMIT ?")
          .all(options.url, options.limit ?? 200)
      : this.db
          .prepare("SELECT * FROM http_cache ORDER BY created_at DESC LIMIT ?")
          .all(options.limit ?? 200)) as unknown as CacheRow[];
    const result: CachedEntryInfo[] = [];
    for (const row of rows) {
      const entry = rowToEntry(row);
      if (!entry) {
        this.deleteRow(row.cache_key);
        continue;
      }
      result.push({
        url: entry.url,
        method: entry.method,
        status: entry.status,
        createdAt: entry.createdAt,
        staleAt: entry.staleAt,
        deleteAt: entry.deleteAt,
        ageMs: Math.max(0, now - entry.createdAt),
        stale: entry.staleAt <= now,
        expired: entry.deleteAt <= now,
        bytes: entry.body.length,
        etag: entry.etag,
        vary: entry.varyNames,
      });
    }
    return result;
  }

  /** Read one stored response without issuing a request. */
  lookup(
    url: string,
    options: { method?: string; headers?: Record<string, string> } = {},
  ): CachedFetchResponse | null {
    const entry = this.findEntry(
      url,
      (options.method ?? "GET").toUpperCase(),
      options.headers ?? {},
    );
    if (!entry) return null;
    const now = this.clock();
    if (entry.deleteAt <= now) return null;
    return buildResponse(entry, {
      fromCache: true,
      revalidated: false,
      stale: entry.staleAt <= now,
      stored: false,
      now,
    });
  }

  /** Remove a single cached URL (all variants and methods). */
  delete(url: string, options: { method?: string } = {}): number {
    const result = options.method
      ? this.db
          .prepare("DELETE FROM http_cache WHERE url = ? AND method = ?")
          .run(url, options.method.toUpperCase())
      : this.db.prepare("DELETE FROM http_cache WHERE url = ?").run(url);
    return Number(result.changes ?? 0);
  }

  clear(): number {
    const result = this.db.prepare("DELETE FROM http_cache").run();
    return Number(result.changes ?? 0);
  }

  private withinLimits(count: number, bytes: number): boolean {
    if (count > this.maxEntries) return false;
    return this.maxBytes === 0 || bytes <= this.maxBytes;
  }

  private totals(): { count: number; bytes: number } {
    const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM http_cache").get() as
      { count: number } | undefined;
    const bytesRow = this.db
      .prepare("SELECT COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM http_cache")
      .get() as { bytes: number } | undefined;
    return { count: Number(countRow?.count ?? 0), bytes: Number(bytesRow?.bytes ?? 0) };
  }

  /** Delete expired rows and enforce the entry and byte caps. */
  cleanup(now = this.clock()): { removedExpired: number; removedOverflow: number } {
    const removedExpired = this.purgeExpired(now);
    const totals = this.totals();
    if (this.withinLimits(totals.count, totals.bytes)) {
      return { removedExpired, removedOverflow: 0 };
    }
    let count = totals.count;
    let bytes = totals.bytes;
    let removedOverflow = 0;
    const rows = this.db
      .prepare(
        "SELECT cache_key, LENGTH(body) AS bytes FROM http_cache ORDER BY created_at ASC, cache_key ASC",
      )
      .all() as Array<{ cache_key: string; bytes: number }>;
    const remove = this.db.prepare("DELETE FROM http_cache WHERE cache_key = ?");
    for (const row of rows) {
      if (this.withinLimits(count, bytes)) break;
      remove.run(row.cache_key);
      count -= 1;
      bytes -= Number(row.bytes ?? 0);
      removedOverflow += 1;
    }
    return { removedExpired, removedOverflow };
  }

  private staleFallback(entry: ParsedEntry, error: unknown): CachedFetchResponse {
    return buildResponse(entry, {
      fromCache: true,
      revalidated: false,
      stale: true,
      stored: false,
      now: this.clock(),
      warning: `network-error: ${errorMessage(error)}`,
    });
  }

  private async serveEntry(
    entry: ParsedEntry,
    init: CachedFetchInit,
    now: number,
  ): Promise<CachedFetchResponse | null> {
    if (entry.deleteAt <= now) return null;
    if (entry.staleAt > now) {
      return buildResponse(entry, {
        fromCache: true,
        revalidated: false,
        stale: false,
        stored: false,
        now,
      });
    }
    const swrUntil = entry.staleAt + staleWhileRevalidateMs(entry.headers);
    if (now < swrUntil) {
      void this.revalidate(entry, init).catch(() => undefined);
      return buildResponse(entry, {
        fromCache: true,
        revalidated: false,
        stale: true,
        stored: false,
        now,
        warning: "stale-while-revalidate",
      });
    }
    if (entry.etag || entry.lastModified) {
      try {
        return await this.revalidate(entry, init);
      } catch (error) {
        if (init.allowStaleOnError !== false) return this.staleFallback(entry, error);
        throw error;
      }
    }
    return null;
  }

  private liveResponse(
    url: string,
    status: number,
    statusText: string,
    headers: Record<string, string>,
    body: Buffer,
    flags: { revalidated: boolean; stored: boolean; fetchedAt: number },
  ): CachedFetchResponse {
    return {
      url,
      status,
      statusText,
      headers,
      body,
      fromCache: false,
      revalidated: flags.revalidated,
      stale: false,
      stored: flags.stored,
      fetchedAt: flags.fetchedAt,
      ageMs: 0,
      text: () => body.toString("utf8"),
      json: <T = unknown>(): T => JSON.parse(body.toString("utf8")) as T,
    };
  }

  private async fetchNetwork(
    url: string,
    method: string,
    requestHeaders: Record<string, string>,
    init: CachedFetchInit,
    entry: ParsedEntry | null,
    now: number,
  ): Promise<CachedFetchResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, this.stripCustomInit(init));
    } catch (error) {
      if (entry && init.allowStaleOnError !== false && entry.deleteAt > now) {
        return this.staleFallback(entry, error);
      }
      throw error;
    }
    const headers = responseHeaderRecord(response.headers);
    const body = Buffer.from(await response.arrayBuffer());
    const fetchedAt = this.clock();
    const stored = this.store({
      url,
      method,
      requestHeaders,
      status: response.status,
      headers,
      body,
      now: fetchedAt,
    });
    return this.liveResponse(url, response.status, response.statusText, headers, body, {
      revalidated: false,
      stored,
      fetchedAt,
    });
  }

  async fetch(url: string, init: CachedFetchInit = {}): Promise<CachedFetchResponse> {
    const method = withDefault(init.method, "GET").toUpperCase();
    const requestHeaders = requestHeadersToRecord(init);
    const now = this.clock();
    const bypass = init.forceRefresh === true || init.cache === "no-store";
    this.cleanup(now);
    const entry = bypass ? null : this.findEntry(url, method, requestHeaders);
    if (entry) {
      const served = await this.serveEntry(entry, init, now);
      if (served) return served;
    }
    return this.fetchNetwork(url, method, requestHeaders, init, entry, now);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.inflight.clear();
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // In-memory databases and read-only handles have no WAL to flush.
    }
    this.db.close();
  }

  private stripCustomInit(init: CachedFetchInit): RequestInit {
    const rest: CachedFetchInit = { ...init };
    delete rest.forceRefresh;
    delete rest.allowStaleOnError;
    return rest;
  }

  private purgeExpired(now: number): number {
    const result = this.db.prepare("DELETE FROM http_cache WHERE delete_at <= ?").run(now);
    return Number(result.changes ?? 0);
  }

  private deleteRow(key: string): void {
    this.db.prepare("DELETE FROM http_cache WHERE cache_key = ?").run(key);
  }

  private findEntry(
    url: string,
    method: string,
    requestHeaders: Record<string, string>,
  ): ParsedEntry | null {
    const rows = this.db
      .prepare(
        "SELECT * FROM http_cache WHERE url = ? AND method = ? AND delete_at > ? ORDER BY created_at DESC",
      )
      .all(url, method, this.clock()) as unknown as CacheRow[];
    for (const row of rows) {
      const entry = rowToEntry(row);
      if (!entry) {
        this.deleteRow(row.cache_key);
        continue;
      }
      if (varyKeyFor(entry.varyNames, requestHeaders) !== entry.varyKey) continue;
      return entry;
    }
    return null;
  }

  private storePolicy(input: {
    method: string;
    requestHeaders: Record<string, string>;
    status: number;
    headers: Record<string, string>;
  }): {
    varyNames: string[];
    varyKey: string;
    etag: string | null;
    lastModified: string | null;
  } | null {
    if (input.method !== "GET" && input.method !== "HEAD") return null;
    if (!CACHEABLE_STATUS.has(input.status)) return null;
    const directives = parseCacheControl(input.headers);
    if (directives["no-store"] === "") return null;
    if (!this.cacheSetCookie && headerValue(input.headers, "set-cookie")) return null;
    if (!this.cacheAuthorized && input.requestHeaders["authorization"]) return null;
    const varyHeader = headerValue(input.headers, "vary");
    const varyNames = varyHeader
      ? varyHeader
          .split(",")
          .map((name) => name.trim().toLowerCase())
          .filter((name) => name.length > 0)
      : [];
    if (varyNames.includes("*")) return null;
    return {
      varyNames,
      varyKey: varyKeyFor(varyNames, input.requestHeaders),
      etag: headerValue(input.headers, "etag"),
      lastModified: headerValue(input.headers, "last-modified"),
    };
  }

  private store(input: {
    url: string;
    method: string;
    requestHeaders: Record<string, string>;
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    now: number;
  }): boolean {
    const policy = this.storePolicy(input);
    if (!policy) return false;
    const key = cacheKeyFor(input.url, input.method, policy.varyKey);
    const maxAge = withDefault(maxAgeMs(input.headers, input.now), this.defaultTtlMs);
    const staleAt = input.now + maxAge;
    const swr = staleWhileRevalidateMs(input.headers);
    const retention =
      policy.etag || policy.lastModified ? Math.max(swr, this.staleRetentionMs) : swr;
    const deleteAt = Math.max(staleAt + retention, input.now + 1_000);
    this.db
      .prepare(
        `INSERT INTO http_cache
           (cache_key, url, method, vary_key, vary_names, status, headers, body,
            etag, last_modified, created_at, stale_at, delete_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           status = excluded.status,
           headers = excluded.headers,
           body = excluded.body,
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           created_at = excluded.created_at,
           stale_at = excluded.stale_at,
           delete_at = excluded.delete_at`,
      )
      .run(
        key,
        input.url,
        input.method,
        policy.varyKey,
        JSON.stringify(policy.varyNames),
        input.status,
        JSON.stringify(input.headers),
        input.body,
        policy.etag,
        policy.lastModified,
        input.now,
        staleAt,
        deleteAt,
      );
    this.cleanup(input.now);
    return true;
  }

  private async revalidate(
    entry: ParsedEntry,
    init: CachedFetchInit,
  ): Promise<CachedFetchResponse> {
    const existing = this.inflight.get(entry.key);
    if (existing) {
      await existing.catch(() => undefined);
      const refreshed = this.findEntry(entry.url, entry.method, requestHeadersToRecord(init));
      if (refreshed) {
        return buildResponse(refreshed, {
          fromCache: true,
          revalidated: true,
          stale: refreshed.staleAt <= this.clock(),
          stored: false,
          now: this.clock(),
        });
      }
    }
    let resolveJob: () => void = () => undefined;
    const job = new Promise<void>((resolveJobPromise) => {
      resolveJob = resolveJobPromise;
    });
    this.inflight.set(entry.key, job);
    try {
      return await this.performRevalidation(entry, init);
    } finally {
      this.inflight.delete(entry.key);
      resolveJob();
    }
  }

  private async performRevalidation(
    entry: ParsedEntry,
    init: CachedFetchInit,
  ): Promise<CachedFetchResponse> {
    const headers = new Headers(
      Object.entries(requestHeadersToRecord(init)).map(([name, value]): [string, string] => [
        name,
        value,
      ]),
    );
    if (entry.etag) headers.set("if-none-match", entry.etag);
    if (entry.lastModified) headers.set("if-modified-since", entry.lastModified);
    const response = await this.fetchImpl(entry.url, {
      ...this.stripCustomInit(init),
      headers,
    });
    const now = this.clock();
    if (response.status === 304) {
      const mergedHeaders = { ...entry.headers, ...responseHeaderRecord(response.headers) };
      const maxAge = maxAgeMs(mergedHeaders, now) ?? this.defaultTtlMs;
      const staleAt = now + maxAge;
      const swr = staleWhileRevalidateMs(mergedHeaders);
      const retention =
        entry.etag || entry.lastModified ? Math.max(swr, this.staleRetentionMs) : swr;
      const deleteAt = Math.max(staleAt + retention, now + 1_000);
      this.db
        .prepare(
          `UPDATE http_cache SET headers = ?, created_at = ?, stale_at = ?, delete_at = ?
           WHERE cache_key = ?`,
        )
        .run(JSON.stringify(mergedHeaders), now, staleAt, deleteAt, entry.key);
      const refreshed: ParsedEntry = {
        ...entry,
        headers: mergedHeaders,
        createdAt: now,
        staleAt,
        deleteAt,
      };
      return buildResponse(refreshed, {
        fromCache: true,
        revalidated: true,
        stale: false,
        stored: false,
        now,
      });
    }
    const responseHeaders = responseHeaderRecord(response.headers);
    const body = Buffer.from(await response.arrayBuffer());
    const stored = this.store({
      url: entry.url,
      method: entry.method,
      requestHeaders: requestHeadersToRecord(init),
      status: response.status,
      headers: responseHeaders,
      body,
      now,
    });
    return {
      url: entry.url,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      body,
      fromCache: false,
      revalidated: true,
      stale: false,
      stored,
      fetchedAt: now,
      ageMs: 0,
      text: () => body.toString("utf8"),
      json: <T = unknown>(): T => JSON.parse(body.toString("utf8")) as T,
    };
  }
}

/** Cache a single request through an explicit cache instance. */
export function fetchCached(
  cache: HttpCache,
  url: string,
  init: CachedFetchInit = {},
): Promise<CachedFetchResponse> {
  return cache.fetch(url, init);
}

/** Create a private SQLite HTTP cache under the Graft data directory by default. */
export function createHttpCache(options: HttpCacheOptions = {}): HttpCache {
  return new HttpCache(options);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
