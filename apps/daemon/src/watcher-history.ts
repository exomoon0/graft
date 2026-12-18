import type { RoutineRecord } from "@graft/domain";
import {
  WATCHER_HISTORY_MAX_LIMIT,
  type SqliteWatcherHistoryStore,
  type WatcherHistoryBucket,
  type WatcherHistoryEntry,
  type WatcherHistoryPoint,
  type WatcherHistoryQuery,
} from "@graft/store";

// Watcher history queries, shared by the CLI/routine tool, MCP `graft_routine action=history`
// and the `watcher.history()` browser_code API. A watcher is addressed by its routine id or its
// title (case-insensitive; ambiguous titles must use the id). History is generic site data kept
// in Graft's SQLite store; it never reads or writes personal/conversation memory.

export interface WatcherHistorySource {
  getRoutine(routineId: string): RoutineRecord | undefined;
  listRoutines(): readonly RoutineRecord[];
  watcherHistory: SqliteWatcherHistoryStore;
}

export interface WatcherHistoryWatcher {
  routineId: string;
  title: string;
  name: string;
  site: string | null;
  enabled: boolean;
  deleted: boolean;
}

export type WatcherHistoryResponse =
  | {
      watcher: WatcherHistoryWatcher;
      kind: "entries";
      count: number;
      entries: WatcherHistoryEntry[];
    }
  | {
      watcher: WatcherHistoryWatcher;
      kind: "points";
      count: number;
      points: WatcherHistoryPoint[];
    }
  | {
      watcher: WatcherHistoryWatcher;
      kind: "buckets";
      bucketMs: number;
      count: number;
      buckets: WatcherHistoryBucket[];
    };

interface ParsedHistoryArgs {
  reference: string;
  field?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  lastN?: number;
  bucketMs?: number;
  raw: boolean;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Resolves a watcher by routine id, else by exact case-insensitive title among live watchers. */
export function resolveWatcher(source: WatcherHistorySource, reference: string): RoutineRecord {
  const ref = reference.trim();
  if (!ref) throw new Error("A watcher name or id is required.");
  const byId = source.getRoutine(ref);
  if (byId) return byId;
  const wanted = ref.toLowerCase();
  const matches = source
    .listRoutines()
    .filter((routine) => !routine.deletedAt && routine.title.trim().toLowerCase() === wanted);
  if (matches.length === 1) return matches[0] as RoutineRecord;
  if (matches.length > 1)
    throw new Error(
      `Watcher name "${ref}" matches ${matches.length} watchers: ` +
        `${matches.map((routine) => `${routine.title} (${routine.routineId})`).join(", ")}. ` +
        "Pass the watcher id instead.",
    );
  throw new Error(`No watcher "${ref}". Run \`graft watchers list\` to see watcher names and ids.`);
}

/** Reads a watcher's time-series history by name or id. */
export function watcherHistoryCall(
  source: WatcherHistorySource,
  args: Record<string, unknown>,
): WatcherHistoryResponse {
  const parsed = parseHistoryArgs(args);
  const routine = resolveWatcher(source, parsed.reference);
  const query: WatcherHistoryQuery = { watcherId: routine.routineId };
  if (parsed.field !== undefined) query.field = parsed.field;
  if (parsed.sinceMs !== undefined) query.sinceMs = parsed.sinceMs;
  if (parsed.untilMs !== undefined) query.untilMs = parsed.untilMs;
  if (parsed.limit !== undefined) query.limit = parsed.limit;
  if (parsed.lastN !== undefined) query.lastN = parsed.lastN;
  const watcher = watcherInfo(routine);
  if (parsed.bucketMs !== undefined) {
    const result = source.watcherHistory.history({ ...query, bucketMs: parsed.bucketMs });
    const buckets = result.kind === "buckets" ? result.buckets : [];
    return {
      watcher,
      kind: "buckets",
      bucketMs: result.kind === "buckets" ? result.bucketMs : parsed.bucketMs,
      count: buckets.length,
      buckets,
    };
  }
  if (parsed.raw) {
    const result = source.watcherHistory.history(query);
    const points = result.kind === "points" ? result.points : [];
    return { watcher, kind: "points", count: points.length, points };
  }
  const result = source.watcherHistory.entries(query);
  return { watcher, kind: "entries", count: result.entries.length, entries: result.entries };
}

function parseHistoryArgs(args: Record<string, unknown>): ParsedHistoryArgs {
  const rawReference = args.name ?? args.routineId;
  const reference = optionalText(rawReference, "name", 200);
  if (!reference) throw new Error("A watcher name or id is required.");
  const field = optionalText(args.field, "field", 100);
  const sinceMs = optionalTime(args.since, "since");
  const untilMs = optionalTime(args.until, "until");
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs >= untilMs)
    throw new Error("since must be before until.");
  const limit = optionalInt(args.limit, "limit", WATCHER_HISTORY_MAX_LIMIT);
  const lastN = optionalInt(args.lastN, "lastN", WATCHER_HISTORY_MAX_LIMIT);
  const bucketMs = optionalInt(args.bucketMs, "bucketMs", Number.MAX_SAFE_INTEGER);
  return {
    reference,
    ...(field !== undefined ? { field } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(lastN !== undefined ? { lastN } : {}),
    ...(bucketMs !== undefined ? { bucketMs } : {}),
    raw: args.raw === true,
  };
}

function watcherInfo(routine: RoutineRecord): WatcherHistoryWatcher {
  return {
    routineId: routine.routineId,
    title: routine.title,
    name: routine.title,
    site: routine.sites?.[0] ?? null,
    enabled: routine.enabled,
    deleted: routine.deletedAt !== null,
  };
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max) throw new Error(`${label} must be at most ${max} characters.`);
  return trimmed;
}

function optionalInt(value: unknown, label: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > max)
    throw new Error(`${label} must be an integer between 1 and ${max}.`);
  return number as number;
}

/** ISO timestamp (date-only until includes that whole UTC day) or epoch milliseconds. */
export function optionalTime(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return validTime(value, label);
  if (typeof value !== "string") throw timeError(label);
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return validTime(Number(text), label);
  if (DATE_ONLY.test(text)) {
    const ms = Date.parse(`${text}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) throw timeError(label);
    return label === "until" ? ms + DAY_MS : ms;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw timeError(label);
  return ms;
}

function validTime(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw timeError(label);
  return value;
}

function timeError(label: string): Error {
  return new Error(
    `${label} must be an ISO time (for example 2026-12-01T09:00:00Z) or epoch milliseconds.`,
  );
}
