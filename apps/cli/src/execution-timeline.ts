import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HandoffCheckpointSchema, scrubSecretText, type HandoffCheckpoint } from "@graft/protocol";
import { dataDirectory } from "./client.js";

// Unified Execution Timeline: a read-only projection of execution events across the CLI cell
// journal, the watcher/handoff event log and the remote task journal, plus an append-only
// execution-events.jsonl written by cell runs. `graft status` and MCP `graft_timeline` project
// it; there is no dashboard or extra UI.

export type TimelineKind = "execution" | "operation" | "watcher" | "request" | "receipt";
export type TimelineSource = "cli" | "events" | "remote-journal" | "timeline";

export interface ExecutionEvent {
  executionId: string;
  ts: string;
  kind: TimelineKind;
  phase: string;
  source: TimelineSource;
  summary?: string;
  ok?: boolean;
  durationMs?: number;
  session?: string;
  browser?: string;
  url?: string;
  site?: string;
  routineId?: string;
  requestId?: string;
  observedPageRead?: boolean;
  handoffCheckpoints?: HandoffCheckpoint[];
}

export interface ExecutionSummary {
  executionId: string;
  latestTs: string;
  kind: TimelineKind;
  status: string;
  events: number;
  summary?: string;
}

export interface TimelineProjection {
  executions: ExecutionSummary[];
  events: ExecutionEvent[];
}

export interface TimelineOptions {
  dataDir?: string;
  executionId?: string;
  limit?: number;
  /** Skip standalone notifications/watchers when selecting the newest recorded run. */
  runsOnly?: boolean;
}

export const executionEventPath = (dataDir: string = dataDirectory()): string =>
  join(dataDir, "execution-events.jsonl");
export const cliJournalPath = (dataDir: string = dataDirectory()): string =>
  join(dataDir, "cli-journal.jsonl");
export const remoteJournalPath = (dataDir: string = dataDirectory()): string =>
  join(dataDir, "remote-task-journal.jsonl");
export const eventsLogPath = (dataDir: string = dataDirectory()): string =>
  join(dataDir, "mcp-events.jsonl");

export function newExecutionId(): string {
  return `exec-${randomUUID()}`;
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = scrubSecretText(value).replace(/\s+/g, " ").trim().slice(0, max);
  return text || undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseCheckpoints(value: unknown): { handoffCheckpoints?: HandoffCheckpoint[] } {
  if (!Array.isArray(value)) return {};
  const handoffCheckpoints = value.slice(0, 64).flatMap((item: unknown) => {
    const parsed = HandoffCheckpointSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  return handoffCheckpoints.length ? { handoffCheckpoints } : {};
}

function sanitizeEvent(event: ExecutionEvent): ExecutionEvent {
  const clean: ExecutionEvent = {
    executionId: cleanText(event.executionId, 160) ?? "unknown",
    ts: cleanText(event.ts, 60) ?? new Date().toISOString(),
    kind: event.kind,
    phase: cleanText(event.phase, 60) ?? "completed",
    source: event.source,
    ...(event.observedPageRead === true ? { observedPageRead: true } : {}),
    ...parseCheckpoints(event.handoffCheckpoints),
  };
  const summary = cleanText(event.summary, 240);
  if (summary) clean.summary = summary;
  if (typeof event.ok === "boolean") clean.ok = event.ok;
  const durationMs = finite(event.durationMs);
  if (durationMs !== undefined) clean.durationMs = Math.max(0, Math.round(durationMs));
  for (const key of ["session", "browser", "url", "site", "routineId", "requestId"] as const) {
    const value = cleanText(event[key], 300);
    if (value) clean[key] = value;
  }
  return clean;
}

async function appendJsonLine(path: string, record: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`);
}

/** Append one event to the durable execution-events log. */
export async function appendExecutionEvent(
  event: ExecutionEvent,
  dataDir: string = dataDirectory(),
): Promise<ExecutionEvent> {
  const clean = sanitizeEvent(event);
  await appendJsonLine(executionEventPath(dataDir), clean);
  return clean;
}

async function jsonLines(path: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value))
        rows.push(value as Record<string, unknown>);
    } catch {
      // A torn line at the tail is skipped, like the event log's.
    }
  }
  return rows;
}

function kindOf(value: unknown): TimelineKind {
  return value === "operation" ||
    value === "watcher" ||
    value === "request" ||
    value === "receipt" ||
    value === "execution"
    ? value
    : "execution";
}

function sourceOf(value: unknown): TimelineSource {
  return value === "events" || value === "remote-journal" || value === "timeline" ? value : "cli";
}

async function readExecutionEvents(dataDir: string): Promise<ExecutionEvent[]> {
  const rows = await jsonLines(executionEventPath(dataDir));
  return rows
    .filter((row) => typeof row.executionId === "string" && typeof row.ts === "string")
    .map((row) => ({
      executionId: String(row.executionId),
      ts: String(row.ts),
      kind: kindOf(row.kind),
      phase: typeof row.phase === "string" ? row.phase : "completed",
      source: sourceOf(row.source),
      ...(row.observedPageRead === true ? { observedPageRead: true } : {}),
      ...parseCheckpoints(row.handoffCheckpoints),
      ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
      ...(typeof row.ok === "boolean" ? { ok: row.ok } : {}),
      ...(typeof row.durationMs === "number" ? { durationMs: row.durationMs } : {}),
      ...(typeof row.session === "string" ? { session: row.session } : {}),
      ...(typeof row.browser === "string" ? { browser: row.browser } : {}),
      ...(typeof row.url === "string" ? { url: row.url } : {}),
      ...(typeof row.site === "string" ? { site: row.site } : {}),
      ...(typeof row.routineId === "string" ? { routineId: row.routineId } : {}),
      ...(typeof row.requestId === "string" ? { requestId: row.requestId } : {}),
    }));
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "cli";
}

async function journalEvents(dataDir: string, explicitIds: Set<string>): Promise<ExecutionEvent[]> {
  const rows = await jsonLines(cliJournalPath(dataDir));
  const events: ExecutionEvent[] = [];
  rows.forEach((row, index) => {
    if (typeof row.ts !== "string") return;
    const session = typeof row.session === "string" ? row.session : "cli";
    const given = typeof row.executionId === "string" && row.executionId ? row.executionId : "";
    const executionId = given || `cell-${safeId(session)}-${row.ts}-${index}`;
    if (explicitIds.has(executionId)) return;
    const isError = row.isError === true;
    const preview = typeof row.resultPreview === "string" ? row.resultPreview : "";
    events.push({
      executionId,
      ts: row.ts,
      kind: "execution",
      phase: isError ? "failed" : "completed",
      source: "cli",
      ok: !isError,
      session,
      ...(typeof row.durationMs === "number" ? { durationMs: row.durationMs } : {}),
      ...(preview ? { summary: preview } : {}),
    });
  });
  return events;
}

const EVENT_LOG_KINDS: Record<string, { kind: TimelineKind; phase: string }> = {
  handoff: { kind: "request", phase: "requested" },
  notification: { kind: "operation", phase: "notified" },
};

function eventLogEvent(row: Record<string, unknown>): ExecutionEvent | undefined {
  if (typeof row.cursor !== "number" || typeof row.firedAt !== "string") return undefined;
  const mapped = EVENT_LOG_KINDS[String(row.kind ?? "")] ?? { kind: "watcher", phase: "fired" };
  const title = typeof row.title === "string" ? row.title : "";
  const site = typeof row.site === "string" ? row.site : "";
  const routineId = typeof row.routineId === "string" ? row.routineId : "";
  return {
    executionId: `event-${row.cursor}`,
    ts: row.firedAt,
    ...mapped,
    source: "events",
    ...(title ? { summary: title } : {}),
    ...(site ? { site } : {}),
    ...(routineId ? { routineId } : {}),
  };
}

async function eventLogEvents(dataDir: string): Promise<ExecutionEvent[]> {
  const rows = await jsonLines(eventsLogPath(dataDir));
  return rows.map(eventLogEvent).filter((event): event is ExecutionEvent => Boolean(event));
}

function remoteSummary(row: Record<string, unknown>, receipt: unknown, phase: string): string {
  if (typeof row.error === "string" && row.error) return row.error;
  if (receipt) {
    const value = receipt as { effect?: unknown; verification?: unknown };
    return `receipt ${String(value.effect ?? "unknown")}/${String(value.verification ?? "unknown")}`;
  }
  return `${String(row.kind ?? "remote task")} ${phase}`;
}

function remoteOk(phase: string, error: unknown): { ok?: boolean } {
  if (phase === "outcome-unknown") return { ok: false };
  if (phase === "result" && !error) return { ok: true };
  return {};
}

function remoteEvent(row: Record<string, unknown>): ExecutionEvent | undefined {
  if (typeof row.taskId !== "string" || typeof row.ts !== "string") return undefined;
  const phase = typeof row.phase === "string" ? row.phase : "result";
  const receipt = row.actionReceipt;
  return {
    executionId: row.taskId,
    ts: row.ts,
    kind: receipt ? "receipt" : "operation",
    phase,
    source: "remote-journal",
    summary: remoteSummary(row, receipt, phase),
    ...remoteOk(phase, row.error),
    ...(typeof row.requestId === "string" ? { requestId: row.requestId } : {}),
    ...(typeof row.remote === "string" ? { site: row.remote } : {}),
  };
}

async function remoteEvents(dataDir: string): Promise<ExecutionEvent[]> {
  const rows = await jsonLines(remoteJournalPath(dataDir));
  return rows.map(remoteEvent).filter((event): event is ExecutionEvent => Boolean(event));
}

function summarize(executionId: string, list: ExecutionEvent[]): ExecutionSummary {
  const sorted = [...list].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
  const last = sorted[sorted.length - 1] as ExecutionEvent;
  const failed = sorted.some((event) => event.ok === false || event.phase === "failed");
  const unknown = sorted.some((event) => event.phase === "outcome-unknown");
  const status = unknown ? "outcome_unknown" : failed ? "failed" : last.phase;
  return {
    executionId,
    latestTs: last.ts,
    kind: last.kind,
    status,
    events: sorted.length,
    ...(last.summary ? { summary: last.summary } : {}),
  };
}

/** Project execution events, newest execution first, or one execution's full event list. */
export async function projectTimeline(options: TimelineOptions = {}): Promise<TimelineProjection> {
  const dataDir = options.dataDir ?? dataDirectory();
  const explicit = await readExecutionEvents(dataDir);
  const explicitIds = new Set(explicit.map((event) => event.executionId));
  const [journal, events, remote] = await Promise.all([
    journalEvents(dataDir, explicitIds),
    eventLogEvents(dataDir),
    remoteEvents(dataDir),
  ]);
  const all = [...explicit, ...journal, ...events, ...remote].sort(
    (a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0),
  );
  if (options.executionId) {
    const matched = all.filter((event) => event.executionId === options.executionId);
    if (!matched.length) return { executions: [], events: [] };
    return {
      executions: [summarize(options.executionId, matched)],
      events: matched,
    };
  }
  const grouped = new Map<string, ExecutionEvent[]>();
  for (const event of all) {
    const list = grouped.get(event.executionId);
    if (list) list.push(event);
    else grouped.set(event.executionId, [event]);
  }
  const summaries = [...grouped.entries()]
    .map(([executionId, list]) => summarize(executionId, list))
    .filter(({ kind }) => !options.runsOnly || ["execution", "operation", "receipt"].includes(kind))
    .filter(
      ({ executionId }) =>
        !options.runsOnly || grouped.get(executionId)?.some(({ source }) => source !== "events"),
    )
    .sort((a, b) => (Date.parse(b.latestTs) || 0) - (Date.parse(a.latestTs) || 0));
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 10) || 10));
  const executions = summaries.slice(0, limit);
  const keep = new Set(executions.map((item) => item.executionId));
  return { executions, events: all.filter((event) => keep.has(event.executionId)) };
}

export function executionSummaryLine(summary: ExecutionSummary): string {
  const details = summary.summary ? `  ${summary.summary}` : "";
  return `${summary.executionId}  ${summary.latestTs}  ${summary.kind}  ${summary.status}  ${summary.events} event${summary.events === 1 ? "" : "s"}${details}`;
}

export function executionEventLine(event: ExecutionEvent): string {
  const details = event.summary ? `  ${event.summary}` : "";
  return `${event.ts}  ${event.kind}  ${event.phase}  ${event.source}${details}`;
}
