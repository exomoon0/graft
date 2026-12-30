import type {
  SqliteWatcherHistoryStore,
  WatcherHistoryEntry,
  WatcherHistoryOutcome,
} from "./sqlite-watcher-history-store.js";

// Universal event helpers for watcher history: explicit provenance (`direct_event` vs
// `polled_diff`) and explicit unobserved interval markers (`unknown_gap`), kept in a separate
// file so `sqlite-watcher-history-store.ts` stays concise and well below the source line limit.

export type WatcherEventSource = "direct_event" | "polled_diff";

export type WatcherGapReason =
  "daemon_restart" | "paused" | "outage" | "pruned" | "unobserved_interval";

export interface WatcherGapInput {
  watcherId: string;
  watcherName?: string | null;
  site?: string | null;
  reason: WatcherGapReason | string;
  fromMs?: number;
  toMs: number;
  detail?: string;
}

/**
 * Records an explicit unobserved interval in watcher history so callers can distinguish
 * missing observations (restart, pause, outage, pruned window) from "no change".
 */
export function recordWatcherGap(store: SqliteWatcherHistoryStore, input: WatcherGapInput): void {
  const message =
    input.detail ??
    (input.fromMs !== undefined
      ? `unknown_gap:${input.reason} (${new Date(input.fromMs).toISOString()}..${new Date(input.toMs).toISOString()})`
      : `unknown_gap:${input.reason}`);
  store.recordPoint({
    watcherId: input.watcherId,
    ...(input.watcherName !== undefined ? { watcherName: input.watcherName } : {}),
    ...(input.site !== undefined ? { site: input.site } : {}),
    field: "unknown_gap",
    ts: input.toMs,
    value: JSON.stringify({
      reason: input.reason,
      ...(input.fromMs !== undefined ? { fromMs: input.fromMs } : {}),
      toMs: input.toMs,
      source: "direct_event",
    }),
    met: false,
    outcome: "unknown_gap" as WatcherHistoryOutcome,
    error: message,
  });
}

export function isUnknownGapEntry(entry: Pick<WatcherHistoryEntry, "outcome">): boolean {
  return entry.outcome === "unknown_gap";
}
