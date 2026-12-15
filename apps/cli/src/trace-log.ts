import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dataDirectory } from "./client.js";

// `graft trace`: one compact JSONL line per tool call in `traces/<session>.jsonl` beside the
// data dir (Linux: ~/.local/share/graft/traces). Allowlisted fields only — never arguments,
// code or secrets; URLs keep origin + path (query/fragment dropped); 7-day pruning.

export interface TraceRecord {
  ts: string;
  session: string;
  tabId: number | null;
  op: string;
  durationMs: number;
  ok: boolean;
  actionsCompleted: boolean | null;
  url: string | null;
}

export interface TraceInput {
  op: string;
  durationMs: number;
  ok: boolean;
  tabId?: unknown;
  actionsCompleted?: unknown;
  url?: unknown;
}

export const TRACE_KEEP_DAYS = 7;
const DAY_MS = 86_400_000;
const PRUNE_ABOVE_BYTES = 1024 * 1024;
const MAX_URL_CHARS = 2048;

/** Beside the data directory (`<app root>/traces`, the data dir's parent). */
export function tracesDirectory(dataDir: string = dataDirectory()): string {
  return join(dirname(dataDir), "traces");
}

/** One safe file-name component: no separators, no leading dots, bounded. */
export function sanitizeSession(session: unknown): string {
  const cleaned = String(session ?? "cli")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 64);
  return cleaned || "cli";
}

export function traceFilePath(session: string, dataDir: string = dataDirectory()): string {
  return join(tracesDirectory(dataDir), `${sanitizeSession(session)}.jsonl`);
}

/** Origin + path only: a query or fragment may carry a session token, so both go. */
export function sanitizeTraceUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, MAX_URL_CHARS);
  } catch {
    return url.split("#")[0]?.split("?")[0]?.slice(0, MAX_URL_CHARS) || null;
  }
}

const intOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const boolOrNull = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

/** The one record shape a line can hold. Extra input fields never reach the file. */
export function buildTraceRecord(
  session: string,
  input: TraceInput,
  now: Date = new Date(),
): TraceRecord {
  const duration = Number(input.durationMs);
  return {
    ts: now.toISOString(),
    session: sanitizeSession(session),
    tabId: intOrNull(input.tabId),
    op: String(input.op).slice(0, 100),
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    ok: input.ok === true,
    actionsCompleted: boolOrNull(input.actionsCompleted),
    url: sanitizeTraceUrl(input.url),
  };
}

/**
 * The allowlisted trace fields of a finished browser_code result, from the fields the daemon
 * derives off the cell envelope (tabId, origin+path url, actions_completed) plus the envelope's
 * own opened/tabStats fallbacks. The cell's return value is never read: a user value that merely
 * looks like {tabId, url} must not become trace provenance.
 */
function tabIdOfResult(record: Record<string, unknown>): unknown {
  if (record.tabId !== undefined) return record.tabId;
  if (Array.isArray(record.opened))
    for (let i = record.opened.length - 1; i >= 0; i--) {
      const opened = record.opened[i] as { tabId?: unknown } | null;
      if (opened && typeof opened === "object" && opened.tabId !== undefined) return opened.tabId;
    }
  const mine = (record.tabStats as { mine?: unknown } | undefined)?.mine;
  return Array.isArray(mine) && mine.length ? mine[mine.length - 1] : undefined;
}

function actionsOfResult(record: Record<string, unknown>): unknown {
  if (record.actions_completed !== undefined) return record.actions_completed;
  if (record.actionsCompleted !== undefined) return record.actionsCompleted;
  if (Array.isArray(record.completedActions)) return record.completedActions.length > 0;
  return typeof record.completedSteps === "number" ? record.completedSteps > 0 : undefined;
}

export function traceFieldsOfResult(result: unknown): {
  tabId?: unknown;
  url?: unknown;
  actionsCompleted?: unknown;
} {
  if (!result || typeof result !== "object") return {};
  const record = result as Record<string, unknown>;
  const tabId = tabIdOfResult(record);
  const actionsCompleted = actionsOfResult(record);
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(typeof record.url === "string" ? { url: record.url } : {}),
    ...(actionsCompleted !== undefined ? { actionsCompleted } : {}),
  };
}

/** Append one line for a finished tool call; prunes first when the file has grown large. */
export async function appendTrace(
  session: string,
  input: TraceInput,
  options: { dataDir?: string; now?: Date } = {},
): Promise<TraceRecord> {
  const record = buildTraceRecord(session, input, options.now);
  const path = traceFilePath(session, options.dataDir);
  await mkdir(dirname(path), { recursive: true });
  const size = await stat(path)
    .then((info) => info.size)
    .catch(() => 0);
  if (size > PRUNE_ABOVE_BYTES) await pruneTraceFile(path, options.now ?? new Date());
  await appendFile(path, `${JSON.stringify(record)}\n`);
  return record;
}

/** Lines still inside the keep window; torn lines drop out. Pure. */
export function pruneTraceText(text: string, now: Date = new Date()): string {
  const cutoff = now.getTime() - TRACE_KEEP_DAYS * DAY_MS;
  const kept = parseTraceText(text).filter((record) => Date.parse(record.ts) >= cutoff);
  return kept.length ? `${kept.map((record) => JSON.stringify(record)).join("\n")}\n` : "";
}

/** Rewrite one trace file without its aged lines. */
export async function pruneTraceFile(path: string, now: Date = new Date()): Promise<void> {
  const text = await readFile(path, "utf8").catch(() => "");
  const kept = pruneTraceText(text, now);
  if (!text || kept === text) return;
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, kept);
  await rename(temp, path);
}

/** Every well-formed record in a trace body, in order. Pure. */
export function parseTraceText(text: string): TraceRecord[] {
  const records: TraceRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<TraceRecord>;
      if (typeof value?.ts !== "string" || typeof value.op !== "string") continue;
      records.push({
        ts: value.ts,
        session: sanitizeSession(value.session),
        tabId: intOrNull(value.tabId),
        op: value.op.slice(0, 100),
        durationMs: typeof value.durationMs === "number" ? value.durationMs : 0,
        ok: value.ok === true,
        actionsCompleted: boolOrNull(value.actionsCompleted),
        url: sanitizeTraceUrl(value.url),
      });
    } catch {
      // A partial write at the tail is skipped, like the event log's.
    }
  }
  return records;
}

/** The last `last` records of one session ([] when there is no file yet). */
export async function readTrace(
  session: string,
  last: number,
  dataDir: string = dataDirectory(),
): Promise<TraceRecord[]> {
  const text = await readFile(traceFilePath(session, dataDir), "utf8").catch(() => "");
  const count = Math.max(1, Math.min(500, Math.floor(last) || 20));
  return parseTraceText(text).slice(-count);
}

/** Every session that has a trace file, sorted. */
export async function listTraceSessions(dataDir: string = dataDirectory()): Promise<string[]> {
  const names = await readdir(tracesDirectory(dataDir)).catch(() => [] as string[]);
  return names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .sort();
}

/** The session whose trace file changed most recently, or null when there is none. */
export async function latestTraceSession(
  dataDir: string = dataDirectory(),
): Promise<string | null> {
  let latest: { session: string; at: number } | null = null;
  for (const session of await listTraceSessions(dataDir)) {
    const at = await stat(traceFilePath(session, dataDir))
      .then((info) => info.mtimeMs)
      .catch(() => 0);
    if (!latest || at > latest.at) latest = { session, at };
  }
  return latest?.session ?? null;
}
