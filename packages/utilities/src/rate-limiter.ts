import Database from "better-sqlite3";
import { dirname, resolve } from "node:path";
import { ensurePrivateDir } from "./fs-util.js";
import { defaultRateLimiterPath } from "./paths.js";
import { parseRetryAfter } from "./fast-poller.js";
import { safeFilePermissions, tuneSqlite } from "./sqlite-util.js";

const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_MAX_REQUESTS = 30;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_ORIGINS = 2_000;
const LOOPBACK_V4 = /^127\./;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS origin_limits (
    origin TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL DEFAULT 0,
    window_count INTEGER NOT NULL DEFAULT 0,
    next_slot_at INTEGER NOT NULL DEFAULT 0,
    blocked_until INTEGER NOT NULL DEFAULT 0,
    blocked_by TEXT NOT NULL DEFAULT '',
    consecutive_429 INTEGER NOT NULL DEFAULT 0,
    last_status INTEGER,
    last_429_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS origin_limits_updated_idx ON origin_limits (updated_at);
  CREATE INDEX IF NOT EXISTS origin_limits_blocked_idx ON origin_limits (blocked_until);
`;

export interface OriginRateLimiterOptions {
  /** SQLite file. `:memory:` is accepted for tests. */
  path?: string;
  clock?: () => number;
  /** Injectable sleep used while a request waits for its slot. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Requests allowed per origin inside one window. Defaults to 30. */
  maxRequests?: number;
  /** Fixed window length. Defaults to 10 seconds. */
  windowMs?: number;
  /** Minimum gap between reservations on one origin. Defaults to windowMs / maxRequests. */
  minSpacingMs?: number;
  /** First computed backoff when a 429 carries no Retry-After. Defaults to 1 second. */
  baseBackoffMs?: number;
  /** Computed backoff ceiling. Defaults to 5 minutes. */
  maxBackoffMs?: number;
  /** Server Retry-After ceiling. Defaults to 24 hours. */
  maxRetryAfterMs?: number;
  /** Bounded retention: rows older than this are pruned. Defaults to 24 hours. */
  retentionMs?: number;
  /** Target maximum origin rows kept. Active blocks survive until their deadline. Defaults to 2,000. */
  maxOrigins?: number;
  /** Structured log hook for 429 blocks; never receives URLs or paths. */
  log?: (line: string) => void;
}

export interface RateLimitDecision {
  origin: string;
  status: number;
  blockedUntil: number;
  waitMs: number;
  retryAfterMs: number | null;
  source: "retry-after" | "backoff" | null;
  consecutive429: number;
}

export interface RateLimitLease {
  origin: string | null;
  loopback: boolean;
  waitedMs: number;
  allowedAt: number;
}

export interface OriginRateLimiterStatus {
  path: string;
  origins: number;
  blocked: number;
  maxOrigins: number;
  retentionMs: number;
  windowMs: number;
  maxRequests: number;
  minSpacingMs: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

interface LimitRow {
  origin: string;
  window_started_at: number;
  window_count: number;
  next_slot_at: number;
  blocked_until: number;
  blocked_by: string;
  consecutive_429: number;
  last_status: number | null;
  last_429_at: number;
  updated_at: number;
}

export interface RateLimitReservation {
  origin: string;
  loopback: boolean;
  waitMs: number;
  allowedAt: number;
}

interface MutableRow {
  windowStartedAt: number;
  windowCount: number;
  nextSlotAt: number;
  blockedUntil: number;
  blockedBy: string;
  consecutive429: number;
}

export interface RateLimitRecordOptions {
  now?: number;
  /** A server-supplied wait in milliseconds, treated exactly like Retry-After. */
  retryAfterMs?: number;
}

function positive(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? Math.floor(value as number) : fallback;
}

function nonNegative(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? -1) >= 0 ? Math.floor(value as number) : fallback;
}

function abortError(): Error {
  const error = new Error("The rate limit wait was aborted");
  error.name = "AbortError";
  return error;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) return resolveSleep();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolveSleep();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Parse a URL or bare host into its lowercase origin (scheme + host + port). */
export function originOf(value: string | URL): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** True for loopback hosts, which the limiter never queues or records. */
export function isLoopbackHost(host: string): boolean {
  const clean = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".localhost")) return true;
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
  return LOOPBACK_V4.test(clean);
}

/** True when a URL's host is loopback (daemon-internal traffic is never throttled). */
export function isLoopbackUrl(value: string | URL): boolean {
  const origin = originOf(value);
  if (!origin) return false;
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function headerLookup(
  headers: HeadersInit | Record<string, unknown> | undefined,
): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get("retry-after") ?? undefined;
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) if (name.toLowerCase() === "retry-after") return value;
    return undefined;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "retry-after") continue;
    if (value === undefined || value === null) return undefined;
    return Array.isArray(value) ? value.join(", ") : String(value);
  }
  return undefined;
}

/** Retry-After from response headers, parsed against the injected clock. */
export function retryAfterFromHeaders(
  headers: HeadersInit | Record<string, unknown> | undefined,
  now = Date.now(),
): number | null {
  return parseRetryAfter(headerLookup(headers), now);
}

function rowToMutable(row: LimitRow | undefined, now: number): MutableRow {
  if (!row) {
    return {
      windowStartedAt: 0,
      windowCount: 0,
      nextSlotAt: 0,
      blockedUntil: 0,
      blockedBy: "",
      consecutive429: 0,
    };
  }
  return {
    windowStartedAt: row.window_started_at,
    windowCount: row.window_count,
    nextSlotAt: row.next_slot_at,
    blockedUntil: row.blocked_until > now ? row.blocked_until : 0,
    blockedBy: row.blocked_until > now ? row.blocked_by : "",
    consecutive429: row.consecutive_429,
  };
}

/** Shared SQLite WAL per-origin limiter: 429 Retry-After always beats computed backoff. */
export class OriginRateLimiter {
  readonly path: string;
  private readonly db: Database.Database;
  private readonly clock: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly minSpacingMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly retentionMs: number;
  private readonly maxOrigins: number;
  private readonly log: ((line: string) => void) | undefined;
  private closed = false;

  constructor(options: OriginRateLimiterOptions = {}) {
    this.path = options.path ?? defaultRateLimiterPath();
    if (this.path !== ":memory:") ensurePrivateDir(dirname(resolve(this.path)));
    this.db = new Database(this.path);
    tuneSqlite(this.db);
    this.db.exec(SCHEMA);
    if (this.path !== ":memory:") safeFilePermissions(this.path);
    this.clock = options.clock ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRequests = positive(options.maxRequests, DEFAULT_MAX_REQUESTS);
    this.windowMs = positive(options.windowMs, DEFAULT_WINDOW_MS);
    this.minSpacingMs = nonNegative(
      options.minSpacingMs,
      Math.floor(this.windowMs / this.maxRequests),
    );
    this.baseBackoffMs = positive(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = positive(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS);
    this.maxRetryAfterMs = positive(options.maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS);
    this.retentionMs = positive(options.retentionMs, DEFAULT_RETENTION_MS);
    this.maxOrigins = positive(options.maxOrigins, DEFAULT_MAX_ORIGINS);
    this.log = options.log;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("OriginRateLimiter is closed");
  }

  private read(origin: string): LimitRow | undefined {
    return this.db.prepare("SELECT * FROM origin_limits WHERE origin = ?").get(origin) as
      LimitRow | undefined;
  }

  private writeRow(origin: string, row: MutableRow, now: number, status?: number): void {
    this.db
      .prepare(
        `INSERT INTO origin_limits (
          origin, window_started_at, window_count, next_slot_at, blocked_until, blocked_by,
          consecutive_429, last_status, last_429_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(origin) DO UPDATE SET
          window_started_at = excluded.window_started_at,
          window_count = excluded.window_count,
          next_slot_at = excluded.next_slot_at,
          blocked_until = excluded.blocked_until,
          blocked_by = excluded.blocked_by,
          consecutive_429 = excluded.consecutive_429,
          last_status = excluded.last_status,
          last_429_at = CASE
            WHEN excluded.last_status = 429 THEN excluded.updated_at
            ELSE origin_limits.last_429_at
          END,
          updated_at = excluded.updated_at`,
      )
      .run(
        origin,
        row.windowStartedAt,
        row.windowCount,
        row.nextSlotAt,
        row.blockedUntil,
        row.blockedBy,
        row.consecutive429,
        status ?? null,
        status === 429 ? now : 0,
        now,
      );
  }

  private pruneWithin(now: number): void {
    const cutoff = now - this.retentionMs;
    this.db
      .prepare("DELETE FROM origin_limits WHERE updated_at < ? AND blocked_until <= ?")
      .run(cutoff, now);
    const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM origin_limits").get() as
      { count: number } | undefined;
    const excess = Number(countRow?.count ?? 0) - this.maxOrigins;
    if (excess <= 0) return;
    this.db
      .prepare(
        `DELETE FROM origin_limits WHERE origin IN (
          SELECT origin FROM origin_limits WHERE blocked_until <= ?
          ORDER BY updated_at ASC, origin ASC LIMIT ?
        )`,
      )
      .run(now, excess);
  }

  /** Reserve the next slot for an origin, persisting it atomically in one transaction. */
  private reserveWithin(origin: string, now: number): RateLimitReservation {
    const existing = this.read(origin);
    const row = rowToMutable(existing, now);
    if (row.windowStartedAt === 0 || now >= row.windowStartedAt + this.windowMs) {
      row.windowStartedAt = now;
      row.windowCount = 0;
    }
    if (row.windowCount >= this.maxRequests) {
      row.windowStartedAt += this.windowMs;
      row.windowCount = 0;
    }
    row.windowCount += 1;
    const slot = Math.max(now, row.blockedUntil, row.nextSlotAt, row.windowStartedAt);
    row.nextSlotAt = slot + this.minSpacingMs;
    this.writeRow(origin, row, now, existing?.last_status ?? undefined);
    this.pruneWithin(now);
    return { origin, loopback: false, waitMs: Math.max(0, slot - now), allowedAt: slot };
  }

  /** Book the next allowed slot for a URL or host without sleeping. */
  reserve(value: string | URL): RateLimitReservation {
    this.assertOpen();
    const origin = originOf(value);
    if (!origin) return { origin: "", loopback: false, waitMs: 0, allowedAt: this.clock() };
    if (isLoopbackUrl(origin)) {
      return { origin, loopback: true, waitMs: 0, allowedAt: this.clock() };
    }
    const now = this.clock();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const reservation = this.reserveWithin(origin, now);
      this.db.exec("COMMIT");
      return reservation;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore a rollback error after a failed transaction.
      }
      throw error;
    }
  }

  /** Wait until this origin may be called again, honoring any active server Retry-After. */
  async acquire(
    value: string | URL,
    options: { signal?: AbortSignal } = {},
  ): Promise<RateLimitLease> {
    this.assertOpen();
    const reservation = this.reserve(value);
    if (!reservation.origin)
      return { origin: null, loopback: false, waitedMs: 0, allowedAt: reservation.allowedAt };
    if (reservation.loopback)
      return {
        origin: reservation.origin,
        loopback: true,
        waitedMs: 0,
        allowedAt: reservation.allowedAt,
      };
    let waitedMs = 0;
    let remaining = reservation.waitMs;
    while (remaining > 0) {
      if (options.signal?.aborted) throw abortError();
      await this.sleep(remaining, options.signal);
      waitedMs += remaining;
      if (options.signal?.aborted) throw abortError();
      remaining = this.remainingMs(reservation.origin);
    }
    return {
      origin: reservation.origin,
      loopback: false,
      waitedMs,
      allowedAt: this.clock(),
    };
  }

  private decisionOf(origin: string, status: number, now: number): RateLimitDecision {
    const row = this.read(origin);
    const blockedUntil = row?.blocked_until ?? 0;
    const source = blockedUntil > now ? (row?.blocked_by as "retry-after" | "backoff" | "") : "";
    return {
      origin,
      status,
      blockedUntil,
      waitMs: Math.max(0, blockedUntil - now),
      retryAfterMs: source === "retry-after" ? Math.max(0, blockedUntil - now) : null,
      source: source === "retry-after" || source === "backoff" ? source : null,
      consecutive429: row?.consecutive_429 ?? 0,
    };
  }

  private apply429(
    row: MutableRow,
    now: number,
    retryAfterMs: number | null,
  ): { blockedUntil: number; source: "retry-after" | "backoff"; retryAfterMs: number | null } {
    if (retryAfterMs !== null) {
      const bounded = Math.min(Math.max(0, retryAfterMs), this.maxRetryAfterMs);
      const until =
        row.blockedBy === "retry-after" && row.blockedUntil > now
          ? Math.max(row.blockedUntil, now + bounded)
          : now + bounded;
      row.blockedUntil = until;
      row.blockedBy = "retry-after";
      row.windowStartedAt = 0;
      row.windowCount = 0;
      row.nextSlotAt = 0;
      return { blockedUntil: until, source: "retry-after", retryAfterMs: bounded };
    }
    row.consecutive429 += 1;
    const computed = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.min(row.consecutive429 - 1, 30),
    );
    if (row.blockedBy === "retry-after" && row.blockedUntil > now) {
      return {
        blockedUntil: row.blockedUntil,
        source: "retry-after",
        retryAfterMs: row.blockedUntil - now,
      };
    }
    row.blockedUntil = now + computed;
    row.blockedBy = "backoff";
    row.windowStartedAt = 0;
    row.windowCount = 0;
    row.nextSlotAt = 0;
    return { blockedUntil: row.blockedUntil, source: "backoff", retryAfterMs: null };
  }

  private retryAfterFor(
    headers: HeadersInit | Record<string, unknown> | undefined,
    options: RateLimitRecordOptions,
    now: number,
  ): number | null {
    if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
      return Math.max(0, options.retryAfterMs);
    }
    return retryAfterFromHeaders(headers, now);
  }

  private applySuccess(row: MutableRow, status: number, now: number): void {
    if (status < 200 || status >= 400) return;
    row.consecutive429 = 0;
    if (row.blockedUntil <= now) {
      row.blockedUntil = 0;
      row.blockedBy = "";
    }
  }

  private recordWithin(
    origin: string,
    status: number,
    retryAfterMs: number | null,
    now: number,
  ): RateLimitDecision {
    const row = rowToMutable(this.read(origin), now);
    if (status === 429 || (status === 503 && retryAfterMs !== null)) {
      const applied = this.apply429(row, now, retryAfterMs);
      this.writeRow(origin, row, now, status);
      return {
        origin,
        status,
        blockedUntil: applied.blockedUntil,
        waitMs: Math.max(0, applied.blockedUntil - now),
        retryAfterMs: applied.retryAfterMs,
        source: applied.source,
        consecutive429: row.consecutive429,
      };
    }
    this.applySuccess(row, status, now);
    this.writeRow(origin, row, now, status);
    return this.decisionOf(origin, status, now);
  }

  private emptyDecision(origin: string, status: number): RateLimitDecision {
    return {
      origin,
      status,
      blockedUntil: 0,
      waitMs: 0,
      retryAfterMs: null,
      source: null,
      consecutive429: 0,
    };
  }

  /** Record one response for an origin; a 429 updates the shared block and returns it. */
  recordResponse(
    value: string | URL,
    status: number,
    headers?: HeadersInit | Record<string, unknown>,
    options: RateLimitRecordOptions = {},
  ): RateLimitDecision {
    this.assertOpen();
    const origin = originOf(value);
    const now = options.now ?? this.clock();
    if (!origin || isLoopbackUrl(origin)) return this.emptyDecision(origin ?? "", status);
    const retryAfterMs = this.retryAfterFor(headers, options, now);
    this.db.exec("BEGIN IMMEDIATE");
    let decision: RateLimitDecision;
    try {
      decision = this.recordWithin(origin, status, retryAfterMs, now);
      this.pruneWithin(now);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore a rollback error after a failed transaction.
      }
      throw error;
    }
    if (status === 429) this.log429(decision);
    return decision;
  }

  private log429(decision: RateLimitDecision): void {
    if (!this.log) return;
    this.log(
      JSON.stringify({
        type: "rate-limit",
        origin: decision.origin,
        status: decision.status,
        source: decision.source,
        blockedUntil: decision.blockedUntil,
        waitMs: decision.waitMs,
      }),
    );
  }

  /** Milliseconds until this origin is clear again (0 for loopback or an unknown origin). */
  remainingMs(value: string | URL): number {
    return Math.max(0, this.blockedUntil(value) - this.clock());
  }

  /** Read an active server/backoff deadline without reserving or sleeping. */
  blockedUntil(value: string | URL): number {
    this.assertOpen();
    const origin = originOf(value);
    if (!origin || isLoopbackUrl(origin)) return 0;
    const until = this.read(origin)?.blocked_until ?? 0;
    return until > this.clock() ? until : 0;
  }

  /** Drop expired rows and enforce the origin cap without evicting active blocks. */
  prune(now = this.clock()): void {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.pruneWithin(now);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore a rollback error after a failed transaction.
      }
      throw error;
    }
  }

  /** Clear one origin, or every origin when no value is given. */
  clear(value?: string | URL): number {
    this.assertOpen();
    if (value === undefined) {
      const result = this.db.prepare("DELETE FROM origin_limits").run();
      return Number(result.changes);
    }
    const origin = originOf(value);
    if (!origin) return 0;
    const result = this.db.prepare("DELETE FROM origin_limits WHERE origin = ?").run(origin);
    return Number(result.changes);
  }

  status(now = this.clock()): OriginRateLimiterStatus {
    this.assertOpen();
    const rows = this.db
      .prepare(
        "SELECT COUNT(*) AS origins, SUM(CASE WHEN blocked_until > ? THEN 1 ELSE 0 END) AS blocked FROM origin_limits",
      )
      .get(now) as { origins: number; blocked: number | null } | undefined;
    return {
      path: this.path,
      origins: Number(rows?.origins ?? 0),
      blocked: Number(rows?.blocked ?? 0),
      maxOrigins: this.maxOrigins,
      retentionMs: this.retentionMs,
      windowMs: this.windowMs,
      maxRequests: this.maxRequests,
      minSpacingMs: this.minSpacingMs,
      baseBackoffMs: this.baseBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** Wrap fetch so each origin waits for a slot and every 429 updates the shared limiter. */
export function createRateLimitedFetch(
  fetchImpl: typeof fetch,
  limiter: OriginRateLimiter,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    await limiter.acquire(url, signal ? { signal } : {});
    const response = await fetchImpl(input, init);
    try {
      limiter.recordResponse(url, response.status, response.headers);
    } catch {
      // A limiter write must never turn a delivered response into a failure.
    }
    return response;
  }) as typeof fetch;
}
