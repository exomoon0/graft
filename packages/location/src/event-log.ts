import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The durable log of routine firings, web notifications, and universal event markers that
// `graft mcp` serves as MCP events. The daemon appends; any number of MCP servers read. Each
// record has a monotonic integer cursor, a stable eventId, and an explicit source distinction
// (`direct_event` vs `polled_diff`), so a reader resumes reliably across restarts.

export type GraftEventKind =
  | "watcher"
  | "listener"
  | "webhook"
  | "handoff"
  | "handoff-completed"
  | "notification"
  | "unknown_gap";

export type GraftEventSource = "direct_event" | "polled_diff";

export type EventGapReason =
  "daemon_restart" | "paused" | "outage" | "pruned" | "unobserved_interval";

export interface GraftEventRecord {
  cursor: number;
  kind: GraftEventKind;
  routineId: string;
  site: string;
  title: string;
  value: unknown;
  firedAt: string;
  /** Stable identifier for deduplication and delivery receipts. */
  eventId?: string;
  /** Caller-supplied idempotency key; takes precedence over eventId for dedup. */
  idempotencyKey?: string;
  /** Explicit provenance: live push (`direct_event`) vs polling comparison (`polled_diff`). */
  source?: GraftEventSource;
  /** Set on `unknown_gap` records to classify an unobserved interval. */
  gapReason?: EventGapReason | string;
  /** Inclusive epoch ms start of an unobserved interval. */
  gapFromMs?: number;
  /** Inclusive epoch ms end of an unobserved interval. */
  gapToMs?: number;
  /** Highest cursor known to have been pruned before retained history. */
  truncatedBeforeCursor?: number;
  /** Routing metadata; never part of the client-facing event. */
  ownerPrincipal?: string;
  browserId?: string;
}

export interface EventLogMeta {
  earliestRetainedCursor: number;
  truncatedBeforeCursor: number;
  droppedCount: number;
  lastPrunedAt?: string;
}

export interface EventLogWindow {
  records: GraftEventRecord[];
  earliestRetainedCursor: number;
  latestCursor: number;
  truncatedBeforeCursor: number;
  droppedCount: number;
}

export interface AppendEventLogOptions {
  /** Maximum retained records; defaults to KEEP with compaction at KEEP * 2. */
  maxRecords?: number;
  /** Maximum age relative to `nowMs` (epoch ms). Records older than cutoff are pruned. */
  maxAgeMs?: number;
  /** Clock override for deterministic tests and retention pruning. */
  nowMs?: number;
}

export interface AppendEventLogResult {
  record: GraftEventRecord;
  deduplicated: boolean;
  prunedCount: number;
}

export interface UnknownGapInput {
  reason: EventGapReason | string;
  routineId?: string;
  site?: string;
  title?: string;
  fromMs?: number;
  toMs?: number;
  value?: unknown;
  ownerPrincipal?: string;
  browserId?: string;
  eventId?: string;
  idempotencyKey?: string;
  firedAt?: string;
  truncatedBeforeCursor?: number;
}

const KEEP = 2000;

export function eventLogPath(dataDirectory: string): string {
  return join(dataDirectory, "mcp-events.jsonl");
}

export function eventLogMetaPath(dataDirectory: string): string {
  return join(dataDirectory, "mcp-events.meta.json");
}

/** Explicit default provenance per event kind. */
export function defaultEventSource(kind: GraftEventKind): GraftEventSource {
  return kind === "watcher" ? "polled_diff" : "direct_event";
}

async function readMeta(dataDirectory: string): Promise<EventLogMeta> {
  try {
    const raw = JSON.parse(
      await readFile(eventLogMetaPath(dataDirectory), "utf8"),
    ) as Partial<EventLogMeta>;
    return {
      earliestRetainedCursor: Number.isSafeInteger(raw.earliestRetainedCursor)
        ? (raw.earliestRetainedCursor as number)
        : 0,
      truncatedBeforeCursor: Number.isSafeInteger(raw.truncatedBeforeCursor)
        ? (raw.truncatedBeforeCursor as number)
        : 0,
      droppedCount: Number.isSafeInteger(raw.droppedCount) ? (raw.droppedCount as number) : 0,
      ...(typeof raw.lastPrunedAt === "string" ? { lastPrunedAt: raw.lastPrunedAt } : {}),
    };
  } catch {
    return { earliestRetainedCursor: 0, truncatedBeforeCursor: 0, droppedCount: 0 };
  }
}

async function writeMeta(dataDirectory: string, meta: EventLogMeta): Promise<void> {
  const path = eventLogMetaPath(dataDirectory);
  await writeFile(`${path}.tmp`, `${JSON.stringify(meta)}\n`);
  await rename(`${path}.tmp`, path);
}

/** Every record in order; an unreadable or torn line is skipped. */
export async function readEventLog(dataDirectory: string): Promise<GraftEventRecord[]> {
  const text = await readFile(eventLogPath(dataDirectory), "utf8").catch(() => "");
  const records: GraftEventRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as GraftEventRecord;
      if (Number.isSafeInteger(record.cursor)) records.push(record);
    } catch {
      // A partial write at the tail is retried by nobody; skip it.
    }
  }
  return records;
}

/** Retained records plus retention/truncation metadata for cursor-gap detection. */
export async function readEventLogWindow(dataDirectory: string): Promise<EventLogWindow> {
  const [records, meta] = await Promise.all([readEventLog(dataDirectory), readMeta(dataDirectory)]);
  const firstCursor = records[0]?.cursor ?? 0;
  const lastCursor = records.at(-1)?.cursor ?? 0;
  const earliestRetainedCursor =
    records.length > 0
      ? firstCursor
      : Math.max(meta.earliestRetainedCursor, meta.truncatedBeforeCursor);
  return {
    records,
    earliestRetainedCursor,
    latestCursor: Math.max(lastCursor, meta.truncatedBeforeCursor),
    truncatedBeforeCursor: meta.truncatedBeforeCursor,
    droppedCount: meta.droppedCount,
  };
}

let appending: Promise<unknown> = Promise.resolve();

/** Append one event with the next cursor. Appends from one process are serialised. */
export function appendEventLog(
  dataDirectory: string,
  event: Omit<GraftEventRecord, "cursor">,
  options?: AppendEventLogOptions,
): Promise<GraftEventRecord> {
  return appendEventLogResult(dataDirectory, event, options).then((result) => result.record);
}

/** Append one event and report whether it was deduplicated and how many old records were pruned. */
export function appendEventLogResult(
  dataDirectory: string,
  event: Omit<GraftEventRecord, "cursor">,
  options: AppendEventLogOptions = {},
): Promise<AppendEventLogResult> {
  const next = appending.then(() => appendNow(dataDirectory, event, options));
  appending = next.catch(() => undefined);
  return next;
}

/** Explicitly record an unobserved interval so callers never confuse missing data with no change. */
export function recordUnknownGap(
  dataDirectory: string,
  input: UnknownGapInput,
  options: AppendEventLogOptions = {},
): Promise<AppendEventLogResult> {
  const firedAt = input.firedAt ?? new Date(options.nowMs ?? Date.now()).toISOString();
  return appendEventLogResult(dataDirectory, buildGapRecord(input, firedAt), options);
}

function buildGapRecord(input: UnknownGapInput, firedAt: string): Omit<GraftEventRecord, "cursor"> {
  const bounds: Partial<GraftEventRecord> = {
    ...(input.fromMs !== undefined ? { gapFromMs: input.fromMs } : {}),
    ...(input.toMs !== undefined ? { gapToMs: input.toMs } : {}),
    ...(input.truncatedBeforeCursor !== undefined
      ? { truncatedBeforeCursor: input.truncatedBeforeCursor }
      : {}),
  };
  const routing: Partial<GraftEventRecord> = {
    ...(input.ownerPrincipal ? { ownerPrincipal: input.ownerPrincipal } : {}),
    ...(input.browserId ? { browserId: input.browserId } : {}),
    ...(input.eventId ? { eventId: input.eventId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };
  return {
    kind: "unknown_gap",
    source: "direct_event",
    routineId: input.routineId ?? "",
    site: input.site ?? "",
    title: input.title ?? `Unknown gap (${input.reason})`,
    gapReason: input.reason,
    ...bounds,
    ...routing,
    value: input.value ?? defaultGapValue(input),
    firedAt,
  };
}

function defaultGapValue(input: UnknownGapInput): Record<string, unknown> {
  return {
    reason: input.reason,
    ...(input.fromMs !== undefined ? { fromMs: input.fromMs } : {}),
    ...(input.toMs !== undefined ? { toMs: input.toMs } : {}),
  };
}

/** Prune retained records by count and/or age, updating metadata and emitting an unknown_gap marker. */
export function pruneEventLog(
  dataDirectory: string,
  options: { maxRecords?: number; maxAgeMs?: number; nowMs?: number } = {},
): Promise<{ prunedCount: number; truncatedBeforeCursor: number }> {
  const next = appending.then(() => pruneNow(dataDirectory, options));
  appending = next.catch(() => undefined);
  return next;
}

function dedupKeyOf(event: Partial<GraftEventRecord>): string | undefined {
  if (typeof event.idempotencyKey === "string" && event.idempotencyKey) return event.idempotencyKey;
  if (typeof event.eventId === "string" && event.eventId) return event.eventId;
  return undefined;
}

function isDuplicate(
  existing: GraftEventRecord,
  candidate: Omit<GraftEventRecord, "cursor">,
): boolean {
  const candidateKey = dedupKeyOf(candidate);
  if (!candidateKey) return false;
  if (existing.ownerPrincipal !== candidate.ownerPrincipal) return false;
  return dedupKeyOf(existing) === candidateKey;
}

async function rewriteRecords(dataDirectory: string, records: GraftEventRecord[]): Promise<void> {
  const path = eventLogPath(dataDirectory);
  const body = records.map((item) => JSON.stringify(item)).join("\n");
  await writeFile(`${path}.tmp`, body ? `${body}\n` : "");
  await rename(`${path}.tmp`, path);
}

function filterByAge(
  records: GraftEventRecord[],
  maxAgeMs: number | undefined,
  nowMs: number,
): { remaining: GraftEventRecord[]; dropped: GraftEventRecord[] } {
  if (maxAgeMs === undefined || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    return { remaining: records, dropped: [] };
  }
  const cutoff = nowMs - maxAgeMs;
  const remaining: GraftEventRecord[] = [];
  const dropped: GraftEventRecord[] = [];
  for (const item of records) {
    const ts = Date.parse(item.firedAt);
    if (Number.isFinite(ts) && ts < cutoff) dropped.push(item);
    else remaining.push(item);
  }
  return { remaining, dropped };
}

function applyRetention(
  records: GraftEventRecord[],
  options: { maxRecords?: number; maxAgeMs?: number; nowMs?: number },
): { kept: GraftEventRecord[]; dropped: GraftEventRecord[] } {
  const age = filterByAge(records, options.maxAgeMs, options.nowMs ?? Date.now());
  const maxRecords = options.maxRecords;
  const limit = maxRecords !== undefined ? Math.max(1, Math.floor(maxRecords)) : KEEP;
  const threshold = maxRecords !== undefined ? limit : KEEP * 2;
  const needsTrim =
    maxRecords !== undefined ? age.remaining.length > threshold : age.remaining.length >= threshold;
  if (!needsTrim) return { kept: age.remaining, dropped: age.dropped };
  const cut = Math.max(0, age.remaining.length - limit);
  return {
    kept: age.remaining.slice(cut),
    dropped: [...age.dropped, ...age.remaining.slice(0, cut)],
  };
}

function nextTruncatedMeta(
  meta: EventLogMeta,
  dropped: GraftEventRecord[],
  fallbackCursor: number,
  keptFirstCursor: number | undefined,
  nowIso: string,
): EventLogMeta {
  const truncatedBeforeCursor = Math.max(meta.truncatedBeforeCursor, dropped.at(-1)?.cursor ?? 0);
  return {
    earliestRetainedCursor: keptFirstCursor ?? fallbackCursor,
    truncatedBeforeCursor,
    droppedCount: meta.droppedCount + dropped.length,
    lastPrunedAt: nowIso,
  };
}

async function appendNow(
  dataDirectory: string,
  event: Omit<GraftEventRecord, "cursor">,
  options: AppendEventLogOptions,
): Promise<AppendEventLogResult> {
  await mkdir(dataDirectory, { recursive: true });
  const existing = await readEventLog(dataDirectory);
  const match = existing.find((item) => isDuplicate(item, event));
  if (match) return { record: match, deduplicated: true, prunedCount: 0 };

  const meta = await readMeta(dataDirectory);
  const cursor = Math.max(existing.at(-1)?.cursor ?? 0, meta.truncatedBeforeCursor) + 1;
  const record: GraftEventRecord = {
    cursor,
    ...event,
    eventId: event.eventId || event.idempotencyKey || `evt:${cursor}`,
    source: event.source ?? defaultEventSource(event.kind),
  };

  const { kept, dropped } = applyRetention([...existing, record], options);
  if (dropped.length > 0) {
    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    await rewriteRecords(dataDirectory, kept);
    await writeMeta(
      dataDirectory,
      nextTruncatedMeta(meta, dropped, cursor, kept[0]?.cursor, nowIso),
    );
    return { record, deduplicated: false, prunedCount: dropped.length };
  }

  await appendFile(eventLogPath(dataDirectory), `${JSON.stringify(record)}\n`);
  return { record, deduplicated: false, prunedCount: 0 };
}

function buildPruneGapRecord(
  existing: GraftEventRecord[],
  truncatedBeforeCursor: number,
  droppedCount: number,
  nowIso: string,
): GraftEventRecord {
  const cursor = Math.max(existing.at(-1)?.cursor ?? 0, truncatedBeforeCursor) + 1;
  return {
    cursor,
    kind: "unknown_gap",
    source: "direct_event",
    eventId: `gap:pruned:${truncatedBeforeCursor}`,
    routineId: "",
    site: "",
    title: `Event log truncated before cursor ${truncatedBeforeCursor}`,
    gapReason: "pruned",
    truncatedBeforeCursor,
    value: { reason: "pruned", droppedCount, truncatedBeforeCursor },
    firedAt: nowIso,
  };
}

async function pruneNow(
  dataDirectory: string,
  options: { maxRecords?: number; maxAgeMs?: number; nowMs?: number },
): Promise<{ prunedCount: number; truncatedBeforeCursor: number }> {
  await mkdir(dataDirectory, { recursive: true });
  const existing = await readEventLog(dataDirectory);
  const meta = await readMeta(dataDirectory);
  if (!existing.length) {
    return { prunedCount: 0, truncatedBeforeCursor: meta.truncatedBeforeCursor };
  }
  const { kept, dropped } = applyRetention(existing, {
    ...options,
    maxRecords: options.maxRecords ?? KEEP,
  });
  if (!dropped.length) {
    return { prunedCount: 0, truncatedBeforeCursor: meta.truncatedBeforeCursor };
  }
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const nextMeta = nextTruncatedMeta(meta, dropped, 0, kept[0]?.cursor, nowIso);
  const gapRecord = buildPruneGapRecord(
    existing,
    nextMeta.truncatedBeforeCursor,
    dropped.length,
    nowIso,
  );
  const finalRecords = [...kept, gapRecord];
  nextMeta.earliestRetainedCursor = finalRecords[0]?.cursor ?? gapRecord.cursor;
  await rewriteRecords(dataDirectory, finalRecords);
  await writeMeta(dataDirectory, nextMeta);
  return { prunedCount: dropped.length, truncatedBeforeCursor: nextMeta.truncatedBeforeCursor };
}
