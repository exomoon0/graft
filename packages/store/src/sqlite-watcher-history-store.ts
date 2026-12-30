import type Database from "better-sqlite3";

// Watcher check time series, in the product store's own SQLite database (graft.sqlite).
// Every watcher (routine) check records its scalar fields here, so a price history can be
// queried long after the pin on home has moved on. Queries are bounded by default and built
// only from fixed SQL fragments with bound parameters: no caller value is ever interpolated
// into the SQL text.
//
// Strict redaction happens on the write path: secret-named fields lose their value, secret-looking
// strings (bearer/JWT/API keys/cards/one-time codes) are scrubbed, and every text value is clipped.
// Retention is bounded per watcher: points older than the retention window relative to the newest
// point, and points beyond the per-watcher cap, are pruned as checks arrive (or explicitly).

export const WATCHER_HISTORY_DEFAULT_LIMIT = 100;
export const WATCHER_HISTORY_MAX_LIMIT = 1000;
export const WATCHER_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const WATCHER_HISTORY_MAX_POINTS_PER_WATCHER = 10_000;
export const WATCHER_HISTORY_MAX_TEXT = 500;

const MAX_FIELDS = 50;
const MAX_DEPTH = 6;
const NUMERIC_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const REDACTED = "<redacted>";

const SECRET_KEY =
  /pass(word|code|phrase)?|secret|token|otp|one[-_ ]?time|2fa|mfa|totp|cookie|authori[sz]ation|api[-_]?key|private[-_]?key|session|cvv|cvc|\bpin\b|ssn|credential/i;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER = /\b(bearer|basic|token)\s+[\w~+/.=-]{8,}/gi;
const KEY_LIKE = /\b(sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA|AIza)[\w-]{12,}/g;
const OTP_PHRASE =
  /\b(code|otp|passcode|pin|verification|one[- ]time)\b([^\d\n]{0,24})(\d{4,8})\b/gi;
const ASSIGNED = /\b(password|passwd|pwd|secret|token|api[-_]?key)\s*[:=]\s*\S+/gi;

export type WatcherHistoryOutcome = "fired" | "unmet" | "failed" | "missed" | "unknown_gap";

export interface WatcherHistoryStoreOptions {
  /** Points older than this (relative to the newest point) are pruned on write. */
  retentionMs?: number;
  /** Oldest points beyond this count per watcher are pruned on write. */
  maxPointsPerWatcher?: number;
  /** Longest stored text value, in characters. */
  maxText?: number;
}

export interface WatcherHistoryPointInput {
  watcherId: string;
  /** Watcher title snapshot, when known. */
  watcherName?: string | null;
  site?: string | null;
  field: string;
  /** Epoch milliseconds. */
  ts: number;
  value?: unknown;
  met?: boolean;
  outcome?: WatcherHistoryOutcome;
  error?: string | null;
}

export interface WatcherHistoryPoint {
  id: number;
  watcherId: string;
  watcherName: string | null;
  site: string | null;
  field: string;
  /** Epoch milliseconds. */
  ts: number;
  /** ISO timestamp of `ts`. */
  at: string;
  valueNum: number | null;
  valueText: string | null;
  /** The stored scalar: numeric when it parses as one, else text. */
  value: string | number | null;
  met: boolean;
  outcome: WatcherHistoryOutcome;
  error: string | null;
}

export interface WatcherHistoryEntry {
  watcherId: string;
  watcherName: string | null;
  site: string | null;
  /** Epoch milliseconds of the check. */
  ts: number;
  at: string;
  outcome: WatcherHistoryOutcome;
  met: boolean;
  error: string | null;
  /** Extracted scalar fields from the check result, keyed by field name. */
  values: Record<string, unknown>;
  /** A `summary` field on the check result, when present. */
  summary?: string;
  /** Explicit `diff` from the check, else field changes against the previous entry. */
  diff?: unknown;
  /** Field changes against the previous entry in the returned window. */
  changes?: Record<string, { before: unknown; after: unknown }>;
}

export interface WatcherHistoryQuery {
  watcherId?: string;
  /** Matches the watcher name snapshot (case-insensitive). */
  watcherName?: string;
  site?: string;
  /** Recorded field/key to filter by (for example "price"). */
  field?: string;
  /** Inclusive lower bound, epoch ms. */
  sinceMs?: number;
  /** Exclusive upper bound, epoch ms: points at exactly untilMs belong to the next range. */
  untilMs?: number;
  /** Newest N points/entries in range, returned oldest first. Bounded like limit. */
  lastN?: number;
  /** Raw points/entries cap. Defaults to 100, clamped to 1000. */
  limit?: number;
  /** When set (> 0), aggregate into buckets of this many milliseconds instead of raw points. */
  bucketMs?: number;
}

export interface WatcherHistoryBucket {
  /** Epoch ms of the bucket start: floor(ts / bucketMs) * bucketMs. */
  bucketStart: number;
  count: number;
  numericCount: number;
  min: number | null;
  max: number | null;
  mean: number | null;
}

export type WatcherHistoryResult =
  | { kind: "points"; points: WatcherHistoryPoint[] }
  | { kind: "buckets"; bucketMs: number; buckets: WatcherHistoryBucket[] };

export interface WatcherHistoryEntriesResult {
  kind: "entries";
  entries: WatcherHistoryEntry[];
}

interface Row {
  id: number;
  watcher_id: string;
  watcher_name: string | null;
  site: string | null;
  field: string;
  ts: number;
  value_num: number | null;
  value_text: string | null;
  met: number;
  outcome: string | null;
  error: string | null;
}

interface GroupKey {
  watcher_id: string;
  ts: number;
  site: string | null;
}

interface PreparedPoint {
  watcherId: string;
  watcherName: string | null;
  site: string | null;
  field: string;
  ts: number;
  value: unknown;
  met: boolean;
  outcome: WatcherHistoryOutcome;
  error: string | null;
}

type PreparedBase = Omit<PreparedPoint, "field" | "value" | "error">;

const COLUMNS =
  "id, watcher_id, watcher_name, site, field, ts, value_num, value_text, met, outcome, error";

export class SqliteWatcherHistoryStore {
  private readonly retentionMs: number;
  private readonly maxPoints: number;
  private readonly maxText: number;

  constructor(
    private readonly database: Database.Database,
    options: WatcherHistoryStoreOptions = {},
  ) {
    this.retentionMs = boundedOption(
      options.retentionMs,
      WATCHER_HISTORY_RETENTION_MS,
      "retentionMs",
    );
    this.maxPoints = boundedOption(
      options.maxPointsPerWatcher,
      WATCHER_HISTORY_MAX_POINTS_PER_WATCHER,
      "maxPointsPerWatcher",
    );
    this.maxText = boundedOption(options.maxText, WATCHER_HISTORY_MAX_TEXT, "maxText");
  }

  recordPoint(point: WatcherHistoryPointInput): void {
    if (!point.watcherId) throw new Error("watcherId is required.");
    if (!Number.isSafeInteger(point.ts) || point.ts < 0)
      throw new Error("ts must be a non-negative integer (epoch ms).");
    const prepared = this.preparePoint({
      watcherId: point.watcherId,
      watcherName: point.watcherName ?? null,
      site: point.site ?? null,
      field: point.field || "value",
      ts: point.ts,
      value: point.value,
      met: point.met === true,
      outcome: point.outcome ?? outcomeOf(point.met === true, point.error ?? null),
      error: point.error ?? null,
    });
    this.database.transaction(() => {
      this.insert(prepared);
      this.pruneForWatcher(point.watcherId);
    })();
  }

  /**
   * Records one watcher check: each scalar field of an object value becomes a point under its
   * key, a scalar value becomes the "value" field, and an error becomes one "value" point
   * carrying the error. Bounded: at most MAX_FIELDS points, texts clipped and secrets redacted.
   */
  recordCheck(
    watcherId: string,
    check: { met: boolean; value?: unknown; error?: string; summary?: string; diff?: unknown },
    options: { ts?: number; site?: string | null; watcherName?: string | null } = {},
  ): number {
    if (!watcherId) throw new Error("watcherId is required.");
    const ts = options.ts ?? Date.now();
    if (!Number.isSafeInteger(ts) || ts < 0)
      throw new Error("ts must be a non-negative integer (epoch ms).");
    const outcome = outcomeOf(check.met, check.error ?? null);
    const base = {
      watcherId,
      watcherName: options.watcherName ?? null,
      site: options.site ?? null,
      ts,
      met: check.met === true,
      outcome,
    };
    const points: PreparedPoint[] = [];
    if (check.error) {
      points.push(this.preparePoint({ ...base, field: "value", error: check.error }));
    } else {
      this.flattenValue(check, base, points);
    }
    this.database.transaction(() => {
      for (const point of points) this.insert(point);
      this.pruneForWatcher(watcherId);
    })();
    return points.length;
  }

  history(query: WatcherHistoryQuery = {}): WatcherHistoryResult {
    const { clauses, params } = where(query);
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    if (query.bucketMs !== undefined) return this.buckets(query, whereSql, params);
    const columns = COLUMNS;
    if (query.lastN !== undefined) {
      const limit = boundedLimit(query.lastN, query.limit);
      const rows = this.database
        .prepare(
          `SELECT ${columns} FROM watcher_history ${whereSql}
           ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(...params, limit) as Row[];
      return { kind: "points", points: rows.reverse().map(toPoint) };
    }
    const limit = boundedLimit(query.limit);
    const rows = this.database
      .prepare(
        `SELECT ${columns} FROM watcher_history ${whereSql}
         ORDER BY ts ASC, id ASC LIMIT ?`,
      )
      .all(...params, limit) as Row[];
    return { kind: "points", points: rows.map(toPoint) };
  }

  /** Groups points into check entries (timestamp, outcome, values, summary, diff/changes). */
  entries(query: WatcherHistoryQuery = {}): WatcherHistoryEntriesResult {
    if (query.bucketMs !== undefined)
      throw new Error("entries() cannot be bucketed; use history().");
    const { clauses, params } = where(query);
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const descending = query.lastN !== undefined;
    const limit = boundedLimit(query.lastN, query.limit);
    const keys = this.database
      .prepare(
        `SELECT watcher_id, ts, site, MIN(id) AS first_id
         FROM watcher_history ${whereSql}
         GROUP BY watcher_id, ts, site
         ORDER BY ts ${descending ? "DESC" : "ASC"}, first_id ${descending ? "DESC" : "ASC"}
         LIMIT ?`,
      )
      .all(...params, limit) as Array<GroupKey & { first_id: number }>;
    if (descending) keys.reverse();
    const entries: WatcherHistoryEntry[] = [];
    let previous: Record<string, unknown> | undefined;
    for (const key of keys) {
      const rows = this.rowsForGroup(clauses, params, key);
      if (!rows.length) continue;
      const entry = entryFromRows(rows, previous, this.maxText);
      entries.push(entry);
      if (entry.outcome !== "missed" && entry.outcome !== "unknown_gap") previous = entry.values;
    }
    return { kind: "entries", entries };
  }

  /** Deletes points older than olderThanMs (ts < olderThanMs). Returns rows deleted. */
  prune(olderThanMs: number, watcherId?: string): number {
    if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 0)
      throw new Error("olderThanMs must be a non-negative integer (epoch ms).");
    const result = watcherId
      ? this.database
          .prepare("DELETE FROM watcher_history WHERE ts < ? AND watcher_id = ?")
          .run(olderThanMs, watcherId)
      : this.database.prepare("DELETE FROM watcher_history WHERE ts < ?").run(olderThanMs);
    return result.changes;
  }

  /** Applies the retention window and per-watcher cap against `nowMs` (default: Date.now()). */
  pruneRetention(nowMs = Date.now(), watcherId?: string): number {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0)
      throw new Error("nowMs must be a non-negative integer (epoch ms).");
    const cutoff = Math.max(0, nowMs - this.retentionMs);
    let deleted = this.prune(cutoff, watcherId);
    const watchers = watcherId
      ? [watcherId]
      : (
          this.database.prepare("SELECT DISTINCT watcher_id FROM watcher_history").all() as Array<{
            watcher_id: string;
          }>
        ).map((row) => row.watcher_id);
    for (const id of watchers) deleted += this.capWatcher(id);
    return deleted;
  }

  private buckets(
    query: WatcherHistoryQuery,
    whereSql: string,
    params: unknown[],
  ): WatcherHistoryResult {
    const bucketMs = boundedInteger(query.bucketMs ?? 0, "bucketMs", 1, Number.MAX_SAFE_INTEGER);
    const limit = boundedLimit(query.limit);
    const rows = this.database
      .prepare(
        `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket_start, COUNT(*) AS count,
                COUNT(value_num) AS numeric_count, MIN(value_num) AS min_value,
                MAX(value_num) AS max_value, AVG(value_num) AS mean_value
         FROM watcher_history ${whereSql}
         GROUP BY bucket_start ORDER BY bucket_start ASC LIMIT ?`,
      )
      .all(bucketMs, bucketMs, ...params, limit) as Array<{
      bucket_start: number;
      count: number;
      numeric_count: number;
      min_value: number | null;
      max_value: number | null;
      mean_value: number | null;
    }>;
    return {
      kind: "buckets",
      bucketMs,
      buckets: rows.map((row) => ({
        bucketStart: row.bucket_start,
        count: row.count,
        numericCount: row.numeric_count,
        min: row.min_value,
        max: row.max_value,
        mean: row.mean_value,
      })),
    };
  }

  private rowsForGroup(clauses: string[], params: unknown[], key: GroupKey): Row[] {
    const groupClauses = [...clauses, "watcher_id = ?", "ts = ?", "site IS ?"];
    const groupParams = [...params, key.watcher_id, key.ts, key.site];
    return this.database
      .prepare(
        `SELECT ${COLUMNS} FROM watcher_history WHERE ${groupClauses.join(" AND ")}
         ORDER BY id ASC`,
      )
      .all(...groupParams) as Row[];
  }

  private flattenValue(
    check: { value?: unknown; summary?: string; diff?: unknown },
    base: PreparedBase,
    points: PreparedPoint[],
  ): void {
    const seen = this.appendValuePoints(check.value, base, points);
    for (const [field, value] of [
      ["summary", check.summary],
      ["diff", check.diff],
    ] as const) {
      if (value !== undefined && !seen.has(field) && points.length < MAX_FIELDS)
        points.push(this.preparePoint({ ...base, field, value }));
    }
  }

  private appendValuePoints(
    value: unknown,
    base: PreparedBase,
    points: PreparedPoint[],
  ): Set<string> {
    const seen = new Set<string>();
    if (Array.isArray(value)) {
      for (const item of value) {
        if (points.length >= MAX_FIELDS) break;
        points.push(this.preparePoint({ ...base, field: "value", value: item }));
      }
      return seen;
    }
    if (value && typeof value === "object") {
      for (const [field, item] of Object.entries(value)) {
        if (points.length >= MAX_FIELDS) break;
        seen.add(field);
        points.push(this.preparePoint({ ...base, field, value: item }));
      }
      return seen;
    }
    points.push(this.preparePoint({ ...base, field: "value", value }));
    return seen;
  }

  private preparePoint(input: {
    watcherId: string;
    watcherName: string | null;
    site: string | null;
    field: string;
    ts: number;
    value?: unknown;
    met: boolean;
    outcome: WatcherHistoryOutcome;
    error?: string | null;
  }): PreparedPoint {
    const field = clip(scrubText(String(input.field || "value")), 100);
    const secretField = SECRET_KEY.test(field);
    const value =
      secretField && input.value !== null && input.value !== undefined ? REDACTED : input.value;
    return {
      watcherId: input.watcherId,
      watcherName: input.watcherName ? sanitizeText(input.watcherName, 120) : null,
      site: input.site ? sanitizeText(input.site, 200) : null,
      field,
      ts: input.ts,
      value: sanitizeValue(value, 0, this.maxText),
      met: input.met,
      outcome: input.outcome,
      error: input.error ? sanitizeText(input.error, this.maxText) : null,
    };
  }

  private insert(point: PreparedPoint): void {
    const { num, text } = scalarValue(point.value, this.maxText);
    this.database
      .prepare(
        `INSERT INTO watcher_history
         (watcher_id, watcher_name, site, field, ts, value_num, value_text, met, outcome, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        point.watcherId,
        point.watcherName,
        point.site,
        point.field,
        point.ts,
        num,
        text,
        point.met ? 1 : 0,
        point.outcome,
        point.error,
      );
  }

  private pruneForWatcher(watcherId: string): void {
    const row = this.database
      .prepare("SELECT MAX(ts) AS newest FROM watcher_history WHERE watcher_id = ?")
      .get(watcherId) as { newest: number | null } | undefined;
    if (row?.newest !== null && row?.newest !== undefined) {
      const cutoff = Math.max(0, row.newest - this.retentionMs);
      this.database
        .prepare("DELETE FROM watcher_history WHERE watcher_id = ? AND ts < ?")
        .run(watcherId, cutoff);
    }
    this.capWatcher(watcherId);
  }

  private capWatcher(watcherId: string): number {
    const result = this.database
      .prepare(
        `DELETE FROM watcher_history WHERE watcher_id = ? AND id NOT IN (
           SELECT id FROM watcher_history WHERE watcher_id = ?
           ORDER BY ts DESC, id DESC LIMIT ?
         )`,
      )
      .run(watcherId, watcherId, this.maxPoints);
    return result.changes;
  }
}

function where(query: WatcherHistoryQuery): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (query.watcherId !== undefined) {
    clauses.push("watcher_id = ?");
    params.push(query.watcherId);
  }
  if (query.watcherName !== undefined) {
    clauses.push("watcher_name = ? COLLATE NOCASE");
    params.push(query.watcherName);
  }
  if (query.site !== undefined) {
    clauses.push("site = ?");
    params.push(query.site);
  }
  if (query.field !== undefined) {
    clauses.push("field = ?");
    params.push(query.field);
  }
  if (query.sinceMs !== undefined) {
    clauses.push("ts >= ?");
    params.push(boundedInteger(query.sinceMs, "sinceMs", 0, Number.MAX_SAFE_INTEGER));
  }
  if (query.untilMs !== undefined) {
    clauses.push("ts < ?");
    params.push(boundedInteger(query.untilMs, "untilMs", 0, Number.MAX_SAFE_INTEGER));
  }
  if (query.sinceMs !== undefined && query.untilMs !== undefined && query.sinceMs >= query.untilMs)
    throw new Error("sinceMs must be before untilMs.");
  return { clauses, params };
}

function entryFromRows(
  rows: Row[],
  previous: Record<string, unknown> | undefined,
  maxText: number,
): WatcherHistoryEntry {
  const values: Record<string, unknown> = {};
  for (const row of rows) values[row.field] = pointValue(row);
  const first = rows[0] as Row;
  const outcome = normalizeOutcome(first.outcome, first.met === 1, first.error);
  const entry: WatcherHistoryEntry = {
    watcherId: first.watcher_id,
    watcherName: first.watcher_name,
    site: first.site,
    ts: first.ts,
    at: new Date(first.ts).toISOString(),
    outcome,
    met: first.met === 1,
    error: first.error,
    values,
  };
  if (values.summary !== undefined && values.summary !== null)
    entry.summary = clip(String(values.summary), maxText);
  const changes =
    previous && outcome !== "missed" && outcome !== "unknown_gap"
      ? diffValues(previous, values)
      : undefined;
  if (changes) entry.changes = changes;
  if ("diff" in values) entry.diff = parseMaybeJson(values.diff);
  else if (changes) entry.diff = changes;
  return entry;
}

function diffValues(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { before: unknown; after: unknown }> | undefined {
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === "summary" || key === "diff") continue;
    if (!Object.is(before[key], after[key]))
      changes[key] = { before: before[key], after: after[key] };
  }
  return Object.keys(changes).length ? changes : undefined;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function boundedOption(value: number | undefined, fallback: number, label: string): number {
  const wanted = value ?? fallback;
  if (!Number.isSafeInteger(wanted) || wanted < 1)
    throw new Error(`${label} must be a positive integer.`);
  return wanted;
}

function boundedLimit(value: number | undefined, fallback?: number): number {
  const wanted = value ?? fallback ?? WATCHER_HISTORY_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(wanted) || wanted < 1)
    throw new Error(`limit must be an integer between 1 and ${WATCHER_HISTORY_MAX_LIMIT}.`);
  // Over-max asks clamp to the cap: the reply is bounded no matter what is requested.
  return Math.min(wanted, WATCHER_HISTORY_MAX_LIMIT);
}

function boundedInteger(value: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  return value;
}

function outcomeOf(met: boolean, error: string | null): WatcherHistoryOutcome {
  if (error) return "failed";
  return met ? "fired" : "unmet";
}

function normalizeOutcome(
  raw: string | null,
  met: boolean,
  error: string | null,
): WatcherHistoryOutcome {
  if (
    raw === "fired" ||
    raw === "unmet" ||
    raw === "failed" ||
    raw === "missed" ||
    raw === "unknown_gap"
  )
    return raw;
  return outcomeOf(met, error);
}

function scalarValue(value: unknown, maxText: number): { num: number | null; text: string | null } {
  if (value === null || value === undefined) return { num: null, text: null };
  if (typeof value === "number")
    return Number.isFinite(value)
      ? { num: value, text: clip(String(value), maxText) }
      : { num: null, text: clip(String(value), maxText) };
  if (typeof value === "boolean") return { num: value ? 1 : 0, text: value ? "true" : "false" };
  if (typeof value === "string") {
    const safe = clip(scrubText(value), maxText);
    const trimmed = safe.trim();
    return {
      num: NUMERIC_TEXT.test(trimmed) ? Number(trimmed) : null,
      text: safe,
    };
  }
  const safe = clip(scrubText(stringify(value)), maxText);
  return { num: null, text: safe };
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function sanitizeValue(value: unknown, depth: number, maxText: number): unknown {
  if (typeof value === "string") return clip(scrubText(value), maxText);
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, MAX_FIELDS).map((item) => sanitizeValue(item, depth + 1, maxText));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, MAX_FIELDS)) {
    if (SECRET_KEY.test(key) && item !== null && item !== undefined) out[key] = REDACTED;
    else out[key] = sanitizeValue(item, depth + 1, maxText);
  }
  return out;
}

function sanitizeText(text: string, max: number): string {
  return clip(scrubText(String(text)), max);
}

/** Tokens, card numbers and one-time codes in one string are replaced. */
function scrubText(text: string): string {
  const withoutTokens = text
    .replace(JWT, REDACTED)
    .replace(BEARER, (_match, kind: string) => `${kind} ${REDACTED}`)
    .replace(KEY_LIKE, REDACTED)
    .replace(ASSIGNED, (_match, key: string) => `${key}=${REDACTED}`)
    .replace(OTP_PHRASE, (_match, word: string, gap: string) => `${word}${gap}${REDACTED}`);
  return redactCards(withoutTokens);
}

function redactCards(text: string): string {
  const out: string[] = [];
  let i = 0;
  let plainStart = 0;
  while (i < text.length) {
    if (!isDigit(text[i]) || isWordAt(text, i - 1)) {
      i += 1;
      continue;
    }
    if (plainStart < i) out.push(text.slice(plainStart, i));
    const run = scanDigitRun(text, i);
    out.push(isCardRun(text, run) ? REDACTED : text.slice(i, run.end));
    i = run.end;
    plainStart = run.end;
  }
  if (plainStart < text.length) out.push(text.slice(plainStart));
  return out.join("");
}

function scanDigitRun(
  text: string,
  start: number,
): { start: number; end: number; digitCount: number } {
  let end = start;
  let digitCount = 0;
  while (end < text.length) {
    const ch = text[end];
    if (isDigit(ch)) {
      digitCount += 1;
      end += 1;
    } else if ((ch === " " || ch === "-") && isDigit(text[end + 1] ?? "")) {
      end += 1;
    } else break;
  }
  return { start, end, digitCount };
}

function isCardRun(text: string, run: { start: number; end: number; digitCount: number }): boolean {
  if (run.digitCount < 13 || run.digitCount > 19 || isWordAt(text, run.end)) return false;
  return luhn(text.slice(run.start, run.end).replace(/\D/g, ""));
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWordAt(text: string, index: number): boolean {
  const ch = text[index] ?? "";
  return /[\w]/.test(ch);
}

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^[2-6]/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

function pointValue(row: Row): string | number | null {
  return row.value_num ?? row.value_text ?? null;
}

function toPoint(row: Row): WatcherHistoryPoint {
  return {
    id: row.id,
    watcherId: row.watcher_id,
    watcherName: row.watcher_name,
    site: row.site,
    field: row.field,
    ts: row.ts,
    at: new Date(row.ts).toISOString(),
    valueNum: row.value_num,
    valueText: row.value_text,
    value: pointValue(row),
    met: row.met === 1,
    outcome: normalizeOutcome(row.outcome, row.met === 1, row.error),
    error: row.error,
  };
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}
