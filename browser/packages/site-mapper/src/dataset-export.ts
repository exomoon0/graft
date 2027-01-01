// Reliable dataset export: one agent-facing path that turns any paged, read-only operation into a
// CSV/JSON dataset with honest completeness. It reuses `drainFeed` (paging, stable-id dedupe,
// repeated-cursor guard, caps) and adds: a durable atomic checkpoint scoped to
// (identity, site, op, query, shape), collision/missing-id/drift accounting, explicit stop reasons,
// a complete | partial | unknown verdict, provenance, and incremental refresh only when the source
// declares newest-first ordering. Cursors are sensitive: they live only in the 0600 checkpoint file
// and never reach results, events, errors or provenance (a short fingerprint stands in).

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  drainFeed,
  type FeedDrainCheckpoint,
  type FeedDrainStopReason,
  type FeedPageFetcher,
} from "./feed-drain.js";
import { isSensitiveKey } from "./redact.js";
import { projectShape, type ShapeFields } from "./shapes.js";

export type DatasetStatus = "complete" | "partial" | "unknown";
export type DatasetStopReason = FeedDrainStopReason | "fetch-error" | "repeated-cursor" | "max-ms";

export interface DatasetScope {
  identity: string;
  site: string;
  op: string;
  /** Call parameters; stored only as a hash. */
  query?: unknown;
  /** Shape name ("" / omitted = raw rows). */
  shape?: string;
}

export interface DatasetExportOptions<T> {
  scope: DatasetScope;
  /** One page of the read-only operation (a mapped op, recipe host call or client). */
  fetchPage: FeedPageFetcher<T>;
  /** The stable id every raw item carries. */
  idOf: (item: T) => string | undefined | null;
  /** Projection applied to each raw item; its hash is part of the checkpoint scope. */
  shapeFields?: ShapeFields;
  /** Source version label (e.g. mapped op version or site model hash). */
  sourceVersion?: string;
  /** Directory holding checkpoints (created 0700). */
  checkpointDir: string;
  /** Directory for the csv/json outputs; omit to skip writing files. */
  outDir?: string;
  /** Output base name (default: the scope hash). */
  name?: string;
  maxPages?: number;
  maxItems?: number;
  maxMs?: number;
  /** "newest-first" declares new rows arrive before old ones: required for incremental refresh. */
  ordering?: "newest-first" | "unordered";
  /** Refresh an earlier complete export instead of starting over (needs ordering). */
  incremental?: boolean;
  /** Ignore any checkpoint and start from the first page. */
  fresh?: boolean;
  /** Mask values of secret-looking keys (default true). */
  redactSensitive?: boolean;
  now?: () => number;
}

export interface DatasetProvenance {
  site: string;
  op: string;
  identity: string;
  shape: string | null;
  queryHash: string;
  scopeKey: string;
  sourceVersion: string | null;
  fetchedAt: string;
  startedAt: string;
  runs: Array<{ fetchedAt: string; pages: number; stop: DatasetStopReason; added: number }>;
}

export interface DatasetExportResult {
  status: DatasetStatus;
  stopReason: DatasetStopReason;
  /** Human-readable why, free of cursors. */
  detail: string;
  rows: Array<Record<string, unknown>>;
  columns: string[];
  counts: {
    rows: number;
    added: number;
    updated: number;
    duplicates: number;
    idCollisions: number;
    missingIds: number;
    pages: number;
  };
  resumed: boolean;
  incremental: boolean;
  /** Source rows are never deleted from a partial or incremental read. */
  deletionsChecked: false;
  drift: { added: string[]; missing: string[] } | null;
  orderingViolations: number;
  cursorFingerprint: string | null;
  provenance: DatasetProvenance;
  files?: { json: string; csv: string; checkpoint: string };
}

interface StoredState {
  version: 1;
  scopeKey: string;
  shapeHash: string;
  cursor?: string;
  offset?: number;
  seenIds: string[];
  pages: number;
  rows: Array<[string, Record<string, unknown>]>;
  complete: boolean;
  startedAt: string;
  runs: DatasetProvenance["runs"];
}

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

/** JSON with sorted keys: equal values hash equally whatever their key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function datasetScopeKey(scope: DatasetScope, shapeFields?: ShapeFields): string {
  return sha(
    canonicalJson({
      identity: scope.identity,
      site: scope.site,
      op: scope.op,
      query: scope.query ?? null,
      shape: scope.shape ?? "",
      fields: shapeFields ?? null,
    }),
  ).slice(0, 32);
}

export const cursorFingerprint = (cursor: string | undefined): string | null =>
  cursor === undefined ? null : `sha256:${sha(cursor).slice(0, 10)}`;

async function atomicWrite(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

async function loadState(path: string): Promise<StoredState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as StoredState;
    return parsed?.version === 1 && Array.isArray(parsed.seenIds) ? parsed : undefined;
  } catch {
    return undefined; // missing or torn file: start clean, never trust a partial write
  }
}

function maskRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row))
    out[key] = isSensitiveKey(key) && value != null ? "<redacted>" : value;
  return out;
}

function toRow(
  item: unknown,
  fields: ShapeFields | undefined,
  redact: boolean,
): Record<string, unknown> {
  const projected = fields ? projectShape(item, fields) : item;
  const row =
    projected && typeof projected === "object" && !Array.isArray(projected)
      ? (projected as Record<string, unknown>)
      : { value: projected };
  return redact ? maskRow(row) : row;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : JSON.stringify(value);
  // Spreadsheet formula guard: text that would execute is prefixed, plain numbers are left alone.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text) && Number.isNaN(Number(text)))
    text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function rowsToCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const lines = [columns.map(csvCell).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(","));
  return lines.join("\n") + "\n";
}

function columnsOf(rows: Array<Record<string, unknown>>): string[] {
  const seen = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) seen.add(key);
  return [...seen];
}

function driftOf(rows: Array<Record<string, unknown>>): DatasetExportResult["drift"] {
  if (rows.length < 2) return null;
  const base = new Set(Object.keys(rows[0] ?? {}));
  const added = new Set<string>();
  const present = new Set<string>();
  for (const row of rows)
    for (const key of Object.keys(row)) {
      present.add(key);
      if (!base.has(key)) added.add(key);
    }
  const missing = [...base].filter((key) => rows.some((row) => !(key in row)));
  return added.size || missing.length ? { added: [...added], missing } : null;
}

interface Setup {
  scopeKey: string;
  shapeHash: string;
  statePath: string;
  usable?: StoredState;
  incremental: boolean;
  resumed: boolean;
  startedAt: string;
}

function wantsIncremental<T>(options: DatasetExportOptions<T>): boolean {
  return options.incremental === true && options.ordering === "newest-first";
}

async function prepare<T>(options: DatasetExportOptions<T>, now: () => number): Promise<Setup> {
  const scopeKey = datasetScopeKey(options.scope, options.shapeFields);
  const shapeHash = sha(canonicalJson(options.shapeFields ?? null)).slice(0, 16);
  const statePath = join(options.checkpointDir, `${scopeKey}.checkpoint.json`);
  await mkdir(options.checkpointDir, { recursive: true, mode: 0o700 });
  const prior = options.fresh ? undefined : await loadState(statePath);
  const usable = prior?.scopeKey === scopeKey && prior.shapeHash === shapeHash ? prior : undefined;
  const incremental = wantsIncremental(options) && usable?.complete === true;
  // A finished export resumes only as an incremental refresh; an unfinished one resumes paging.
  const resumed = !!usable && (incremental || !usable.complete);
  const startedAt = usable?.startedAt ?? new Date(now()).toISOString();
  return { scopeKey, shapeHash, statePath, usable, incremental, resumed, startedAt };
}

/** Page-by-page accounting: dedupe, id clashes, missing ids, in-place refreshes, ordering. */
class Ledger<T> {
  rows: Map<string, Record<string, unknown>>;
  readonly known: Set<string>;
  readonly newRows = new Map<string, Record<string, unknown>>();
  private readonly hashes = new Map<string, string>();
  private readonly pageSeen = new Map<string, string>();
  duplicates = 0;
  idCollisions = 0;
  missingIds = 0;
  updated = 0;
  orderingViolations = 0;
  claimedTotal: number | undefined;
  fetched = 0;
  timedOut = false;
  private readonly deadline: number;

  constructor(
    private readonly options: DatasetExportOptions<T>,
    private readonly setup: Setup,
    private readonly now: () => number,
  ) {
    const prior = setup.resumed && setup.usable ? setup.usable.rows : [];
    this.rows = new Map(prior);
    this.known = new Set(this.rows.keys());
    for (const [id, row] of this.rows) this.hashes.set(id, sha(canonicalJson(row)));
    this.deadline = options.maxMs ? now() + options.maxMs : Infinity;
  }

  fetchPage: FeedPageFetcher<T> = async (request) => {
    if (this.now() > this.deadline) {
      this.timedOut = true;
      return { items: [], hasMore: false };
    }
    const page = await this.options.fetchPage(request);
    this.fetched += 1;
    if (typeof page.total === "number") this.claimedTotal = page.total;
    let sawKnown = false;
    const items: T[] = [];
    for (const item of page.items) {
      const id = this.idFor(item);
      if (id === undefined) continue;
      this.record(id, item);
      if (this.setup.incremental) sawKnown = this.trackOrder(id, sawKnown);
      items.push(item);
    }
    return { ...page, items };
  };

  private idFor(item: T): string | undefined {
    const raw = this.options.idOf(item);
    if (raw === undefined || raw === null || String(raw) === "") {
      this.missingIds += 1;
      return undefined;
    }
    return String(raw);
  }

  private trackOrder(id: string, sawKnown: boolean): boolean {
    if (this.known.has(id)) return true;
    if (sawKnown) this.orderingViolations += 1;
    return sawKnown;
  }

  private record(id: string, item: T): void {
    const row = toRow(item, this.options.shapeFields, this.options.redactSensitive !== false);
    const digest = sha(canonicalJson(row));
    const earlier = this.hashes.get(id) ?? this.pageSeen.get(id);
    if (earlier === undefined) {
      this.pageSeen.set(id, digest);
      this.newRows.set(id, row);
    } else if (earlier === digest) this.duplicates += 1;
    else if (this.setup.incremental && this.known.has(id) && !this.pageSeen.has(id)) {
      this.rows.set(id, row); // same id, new content from a newer read: refresh in place
      this.hashes.set(id, digest);
      this.updated += 1;
    } else this.idCollisions += 1; // first row wins; the clash is reported, never hidden
  }
}

interface Outcome<T> {
  stop: DatasetStopReason;
  detail: string;
  items: T[];
  kept: Set<string>;
  checkpoint?: FeedDrainCheckpoint;
}

function resumePoint(setup: Setup, now: () => number): FeedDrainCheckpoint | undefined {
  const u = setup.usable;
  if (!setup.resumed || !u || u.complete) return undefined;
  return {
    ...(u.cursor !== undefined ? { cursor: u.cursor } : {}),
    ...(u.offset !== undefined ? { offset: u.offset } : {}),
    seenIds: u.seenIds,
    pages: u.pages,
    updatedAt: new Date(now()).toISOString(),
  };
}

function failure<T>(error: unknown, ledger: Ledger<T>, last?: FeedDrainCheckpoint): Outcome<T> {
  const repeated = (error as { code?: string }).code === "FEED_DRAIN_REPEATED_CURSOR";
  // The message never echoes a cursor: say what happened, keep the secret in the checkpoint.
  const detail = repeated
    ? "the source returned a cursor it had already used; stopped to avoid looping"
    : `page fetch failed (${error instanceof Error ? error.name : "error"}); progress is checkpointed`;
  // A hard failure loses the drain's in-memory items; the last checkpoint says what was kept.
  const seen = new Set(last?.seenIds ?? []);
  const kept = new Set([...ledger.newRows.keys()].filter((id) => seen.has(id)));
  return {
    stop: repeated ? "repeated-cursor" : "fetch-error",
    detail,
    items: [],
    kept,
    ...(last ? { checkpoint: last } : {}),
  };
}

function verdict<T>(
  stop: DatasetStopReason,
  ledger: Ledger<T>,
  total: number,
  detail: string,
): { status: DatasetStatus; detail: string } {
  const clean = !ledger.missingIds && !ledger.idCollisions;
  if (stop === "exhausted") {
    const claimed = ledger.claimedTotal;
    if (claimed !== undefined && claimed !== total + ledger.missingIds)
      return { status: "unknown", detail: `source claimed ${claimed} rows but ${total} were read` };
    if (!clean) return { status: "unknown", detail: "some rows lacked an id or clashed on one" };
    return { status: "complete", detail: "the source reported no further pages" };
  }
  if (stop === "known-id") {
    if (ledger.orderingViolations)
      return {
        status: "unknown",
        detail: "new rows appeared after a known one: the source is not newest-first",
      };
    return {
      status: clean ? "complete" : "unknown",
      detail:
        "reached rows from the previous export; everything newer is included (older rows not re-read, deletions not checked)",
    };
  }
  if (stop === "empty-page")
    return { status: "unknown", detail: "an empty page arrived without an end-of-feed signal" };
  return {
    status: "partial",
    detail: detail || `stopped at the ${stop} limit with more rows possibly remaining`,
  };
}

async function runDrain<T>(
  options: DatasetExportOptions<T>,
  setup: Setup,
  ledger: Ledger<T>,
  now: () => number,
  save: (cp: FeedDrainCheckpoint) => Promise<void>,
): Promise<Outcome<T>> {
  const resume = resumePoint(setup, now);
  let last = resume;
  try {
    const result = await drainFeed<T>({
      fetchPage: ledger.fetchPage,
      idOf: (item) => String(options.idOf(item)),
      ...(setup.incremental ? { knownIds: ledger.known } : {}),
      ...(resume ? { resume } : {}),
      maxPages: options.maxPages ?? 50,
      maxItems: options.maxItems ?? 5000,
      now,
      onCheckpoint: async (cp) => {
        last = cp;
        await save(cp);
      },
    });
    return {
      stop: ledger.timedOut ? "max-ms" : result.stoppedReason,
      detail: "",
      items: result.items,
      kept: new Set(),
      checkpoint: result.checkpoint,
    };
  } catch (error) {
    return failure(error, ledger, last);
  }
}

function mergeRows<T>(
  options: DatasetExportOptions<T>,
  setup: Setup,
  ledger: Ledger<T>,
  outcome: Outcome<T>,
): { merged: Map<string, Record<string, unknown>>; added: number } {
  // Only ids the drain actually took count; a mid-page cap leaves the rest unseen.
  const taken = new Set([...outcome.items.map((i) => String(options.idOf(i))), ...outcome.kept]);
  const added = [...ledger.newRows].filter(([id]) => taken.has(id));
  const merged = setup.incremental
    ? new Map([...added, ...ledger.rows])
    : new Map([...ledger.rows, ...added]);
  if (ledger.orderingViolations)
    for (const [id, row] of ledger.newRows) if (!merged.has(id)) merged.set(id, row);
  return { merged, added: added.length };
}

export async function exportDataset<T>(
  options: DatasetExportOptions<T>,
): Promise<DatasetExportResult> {
  const now = options.now ?? Date.now;
  const setup = await prepare(options, now);
  const ledger = new Ledger<T>(options, setup, now);
  const runs = setup.resumed ? (setup.usable?.runs ?? []) : [];
  const store = async (
    cp: FeedDrainCheckpoint,
    complete: boolean,
    rows: Array<[string, Record<string, unknown>]>,
    history = runs,
  ): Promise<void> => {
    const state: StoredState = {
      version: 1,
      scopeKey: setup.scopeKey,
      shapeHash: setup.shapeHash,
      ...(complete || cp.cursor === undefined ? {} : { cursor: cp.cursor }),
      ...(complete || cp.offset === undefined ? {} : { offset: cp.offset }),
      seenIds: cp.seenIds,
      pages: cp.pages,
      rows,
      complete,
      startedAt: setup.startedAt,
      runs: history,
    };
    await atomicWrite(setup.statePath, JSON.stringify(state));
  };
  const midRun = async (cp: FeedDrainCheckpoint): Promise<void> => {
    const seen = new Set(cp.seenIds);
    const kept = [...ledger.newRows, ...ledger.rows].filter(
      ([id]) => seen.has(id) || ledger.known.has(id),
    );
    await store(cp, false, kept);
  };

  const outcome = await runDrain(options, setup, ledger, now, midRun);
  const { merged, added } = mergeRows(options, setup, ledger, outcome);
  const allRows = [...merged.values()];
  const { status, detail } = verdict(outcome.stop, ledger, allRows.length, outcome.detail);

  const finishedAt = new Date(now()).toISOString();
  const history = [
    ...runs,
    { fetchedAt: finishedAt, pages: ledger.fetched, stop: outcome.stop, added },
  ].slice(-20);
  const cp = outcome.checkpoint ?? { seenIds: [], pages: 0, updatedAt: finishedAt };
  const seenIds = [...new Set([...cp.seenIds, ...merged.keys()])];
  // The final write carries the merged rows so a restart never loses any.
  await store({ ...cp, seenIds }, status === "complete", [...merged], history);

  const result = buildResult({ options, setup, ledger, outcome, allRows, added, status, detail });
  result.provenance.runs = history;
  result.provenance.fetchedAt = finishedAt;
  if (options.outDir) result.files = await writeFiles(options, setup, result);
  return result;
}

interface BuildInput<T> {
  options: DatasetExportOptions<T>;
  setup: Setup;
  ledger: Ledger<T>;
  outcome: Outcome<T>;
  allRows: Array<Record<string, unknown>>;
  added: number;
  status: DatasetStatus;
  detail: string;
}

function buildResult<T>(input: BuildInput<T>): DatasetExportResult {
  const { options, setup, ledger, outcome, allRows } = input;
  return {
    status: input.status,
    stopReason: outcome.stop,
    detail: input.detail,
    rows: allRows,
    columns: columnsOf(allRows),
    counts: {
      rows: allRows.length,
      added: input.added,
      updated: ledger.updated,
      duplicates: ledger.duplicates,
      idCollisions: ledger.idCollisions,
      missingIds: ledger.missingIds,
      pages: ledger.fetched,
    },
    resumed: setup.resumed,
    incremental: setup.incremental,
    deletionsChecked: false,
    drift: driftOf(allRows),
    orderingViolations: ledger.orderingViolations,
    cursorFingerprint: cursorFingerprint(outcome.checkpoint?.cursor),
    provenance: {
      site: options.scope.site,
      op: options.scope.op,
      identity: options.scope.identity,
      shape: options.scope.shape || null,
      queryHash: sha(canonicalJson(options.scope.query ?? null)).slice(0, 16),
      scopeKey: setup.scopeKey,
      sourceVersion: options.sourceVersion ?? null,
      fetchedAt: "",
      startedAt: setup.startedAt,
      runs: [],
    },
  };
}

async function writeFiles<T>(
  options: DatasetExportOptions<T>,
  setup: Setup,
  result: DatasetExportResult,
): Promise<NonNullable<DatasetExportResult["files"]>> {
  await mkdir(options.outDir as string, { recursive: true });
  const base = join(options.outDir as string, options.name ?? setup.scopeKey);
  const doc = {
    status: result.status,
    stopReason: result.stopReason,
    detail: result.detail,
    counts: result.counts,
    drift: result.drift,
    provenance: result.provenance,
    columns: result.columns,
    rows: result.rows,
  };
  await atomicWrite(`${base}.json`, JSON.stringify(doc, null, 2));
  await atomicWrite(`${base}.csv`, rowsToCsv(result.rows, result.columns));
  return { json: `${base}.json`, csv: `${base}.csv`, checkpoint: setup.statePath };
}

/** Removes an export's checkpoint (e.g. after the user asks for a clean start). */
export async function clearDatasetCheckpoint(
  checkpointDir: string,
  scope: DatasetScope,
  shapeFields?: ShapeFields,
): Promise<void> {
  await rm(join(checkpointDir, `${datasetScopeKey(scope, shapeFields)}.checkpoint.json`), {
    force: true,
  });
}
