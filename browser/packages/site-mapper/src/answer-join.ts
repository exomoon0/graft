// Declarative compiled ID-keyed answer join and once-per-handle session write gate (G16).
// Pure deterministic runtime: zero LLM calls, no general database server, no personal memory store.

import { createHash } from "node:crypto";
export {
  SessionWriteGate,
  type WriteHandleConsumeInput,
  type WriteHandleConsumeResult,
  type WriteHandleIssueInput,
  type WriteHandleRecord,
  type WriteHandleRefusalCode,
  type WriteHandleState,
} from "./write-handle-gate.js";

type Row = Record<string, unknown>;

const NAME_ONLY_KEY =
  /^(?:customer_?name|buyer_?name|client_?name|recipient_?name|full_?name|first_?name|last_?name|display_?name|user_?name|name)$/i;

export function assertIdKey(key: unknown, label: string): string {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error(`INVALID_INPUT: ${label} must be a non-empty ID key name`);
  }
  const leaf = key.split(".").pop() ?? key;
  if (NAME_ONLY_KEY.test(leaf.trim())) {
    throw new Error(
      `INVALID_INPUT: ${label} '${key}' cannot match by customer name alone; use a stable ID key`,
    );
  }
  return key.trim();
}

export interface AnswerJoinSourceSpec {
  id: string;
  context: string;
  operation: string;
  scopes?: readonly string[];
  /** Key field on this source's returned rows (never name-only). */
  key: string;
  /** Field on the anchor row or `<prevSourceId>.<field>` supplying lookup IDs. */
  fromKey?: string;
  fields?: readonly string[];
}

export interface CompiledAnswerJoinSpec {
  id: string;
  version?: number;
  anchorId?: string;
  anchorContext: string;
  anchorOperation: string;
  anchorScopes?: string[];
  anchorKey: string;
  sources: AnswerJoinSourceSpec[];
  compare?: Array<{ left: string; right: string; field?: string }>;
  maxAgeMs?: number;
}

export interface CompiledAnswerJoinPlan {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
  readonly anchorId: string;
  readonly anchorContext: string;
  readonly anchorOperation: string;
  readonly anchorScopes: readonly string[];
  readonly anchorKey: string;
  readonly sources: readonly Readonly<AnswerJoinSourceSpec>[];
  readonly compare: readonly Readonly<{ left: string; right: string; field?: string }>[];
  readonly maxAgeMs?: number;
}

export interface AnswerJoinInvokeRequest {
  id: string;
  context: string;
  operation: string;
  keyField: string;
  keys?: unknown[];
  scopes: readonly string[];
}

export interface AnswerJoinInvokeResult {
  rows: Row[];
  fetchedAt?: number | string;
}

export type AnswerJoinInvoker = (
  request: AnswerJoinInvokeRequest,
) => Promise<AnswerJoinInvokeResult | Row[]>;

export interface AnswerJoinRunOptions {
  anchorKeys?: unknown[];
  grantedScopes?: readonly string[];
  allowedContexts?: readonly string[];
  now?: number;
  maxAgeMs?: number;
}

export interface AnswerJoinMismatch {
  field: string;
  sources: Record<string, unknown>;
  reason: string;
}

export interface AnswerJoinFreshness {
  fetchedAt?: string;
  ageMs?: number;
  stale?: boolean;
  status: "ok" | "unavailable" | "forbidden";
}

export interface AnswerJoinRecord {
  key: unknown;
  status: "complete" | "partial" | "missing" | "ambiguous" | "unavailable";
  data: Row;
  sourceFields: Record<string, Row | Row[] | null>;
  missing: string[];
  ambiguous: string[];
  unavailable: string[];
  mismatches: AnswerJoinMismatch[];
  freshness: Record<string, AnswerJoinFreshness>;
}

export interface AnswerJoinRunResult {
  planId: string;
  digest: string;
  models: 0;
  records: AnswerJoinRecord[];
  summary: {
    total: number;
    complete: number;
    partial: number;
    missing: number;
    ambiguous: number;
    unavailable: number;
    mismatches: number;
    stale: boolean;
  };
  freshness: {
    oldestAgeMs?: number;
    newestAgeMs?: number;
    stale: boolean;
    sources: Record<string, AnswerJoinFreshness>;
  };
  unavailableSources: Array<{ id: string; status: "unavailable" | "forbidden"; error?: string }>;
}

function keyToken(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "object" ? JSON.stringify(value) : `${typeof value}:${String(value)}`;
}

function readPath(row: Row | null | undefined, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (value, part) =>
        value == null || typeof value !== "object" ? undefined : (value as Row)[part],
      row,
    );
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function checkPermission(
  sourceId: string,
  context: string,
  scopes: readonly string[],
  grantedScopes?: readonly string[],
  allowedContexts?: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (allowedContexts !== undefined && !allowedContexts.includes(context)) {
    return {
      ok: false,
      reason: `PERMISSION_DENIED: source '${sourceId}' context '${context}' is outside allowedContexts`,
    };
  }
  if (scopes.length > 0) {
    if (!grantedScopes) {
      return {
        ok: false,
        reason: `PERMISSION_DENIED: source '${sourceId}' requires scopes [${scopes.join(", ")}]`,
      };
    }
    const missing = scopes.filter((scope) => !grantedScopes.includes(scope));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `PERMISSION_DENIED: source '${sourceId}' missing scope(s): ${missing.join(", ")}`,
      };
    }
  }
  return { ok: true };
}

function projectRow(row: Row, fields?: readonly string[]): Row {
  if (!fields || fields.length === 0) return { ...row };
  const out: Row = {};
  for (const field of fields) if (field in row) out[field] = row[field];
  return out;
}

function validateSourceSpec(
  source: AnswerJoinSourceSpec,
  knownIds: Set<string>,
): Readonly<AnswerJoinSourceSpec> {
  if (!source.id?.trim()) throw new Error("INVALID_INPUT: each source requires an id");
  if (knownIds.has(source.id)) {
    throw new Error(`INVALID_INPUT: duplicate source id '${source.id}'`);
  }
  if (!source.context?.trim() || !source.operation?.trim()) {
    throw new Error(`INVALID_INPUT: source '${source.id}' requires context and operation`);
  }
  const key = assertIdKey(source.key, `source '${source.id}' key`);
  const fromKey = validateFromKey(source.id, source.fromKey, knownIds);
  knownIds.add(source.id);
  return Object.freeze({
    id: source.id.trim(),
    context: source.context.trim(),
    operation: source.operation.trim(),
    scopes: Object.freeze([...(source.scopes ?? [])]),
    key,
    fromKey,
    fields: source.fields ? Object.freeze([...source.fields]) : undefined,
  });
}

function validateFromKey(
  sourceId: string,
  rawFromKey: string | undefined,
  knownIds: Set<string>,
): string | undefined {
  if (rawFromKey === undefined) return undefined;
  const fromKey = assertIdKey(rawFromKey, `source '${sourceId}' fromKey`);
  if (fromKey.includes(".")) {
    const refId = fromKey.slice(0, fromKey.indexOf("."));
    if (!knownIds.has(refId)) {
      throw new Error(
        `INVALID_INPUT: source '${sourceId}' fromKey references unknown or later source '${refId}'`,
      );
    }
  }
  return fromKey;
}

function validateSpecEnvelope(spec: CompiledAnswerJoinSpec): void {
  if (!spec || typeof spec !== "object") {
    throw new Error("INVALID_INPUT: compileAnswerJoin expects a spec object");
  }
  if (!spec.id?.trim()) {
    throw new Error("INVALID_INPUT: answer join spec requires an id");
  }
  if (!spec.anchorContext?.trim() || !spec.anchorOperation?.trim()) {
    throw new Error("INVALID_INPUT: answer join spec requires anchorContext and anchorOperation");
  }
  if (!Array.isArray(spec.sources) || spec.sources.length === 0) {
    throw new Error("INVALID_INPUT: answer join spec requires at least one downstream source");
  }
}

/** Validate and compile a declarative ID-keyed answer join into an immutable plan. */
export function compileAnswerJoin(spec: CompiledAnswerJoinSpec): CompiledAnswerJoinPlan {
  validateSpecEnvelope(spec);
  const anchorId = (spec.anchorId ?? "anchor").trim();
  const anchorKey = assertIdKey(spec.anchorKey, "anchorKey");
  const knownIds = new Set<string>([anchorId]);
  const frozenSources = spec.sources.map((source) => validateSourceSpec(source, knownIds));
  const compare = Object.freeze((spec.compare ?? []).map((rule) => Object.freeze({ ...rule })));
  const canonical = {
    id: spec.id.trim(),
    version: spec.version ?? 1,
    anchorId,
    anchorContext: spec.anchorContext.trim(),
    anchorOperation: spec.anchorOperation.trim(),
    anchorScopes: Object.freeze([...(spec.anchorScopes ?? [])]),
    anchorKey,
    sources: Object.freeze(frozenSources),
    compare,
    maxAgeMs: spec.maxAgeMs,
  };
  const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
  return Object.freeze({ ...canonical, digest });
}

function parseFreshness(
  value: number | string | undefined,
  now: number,
  maxAgeMs: number | undefined,
): AnswerJoinFreshness {
  if (value === undefined) return { status: "ok" };
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return { status: "ok" };
  const ageMs = Math.max(0, now - ms);
  return {
    fetchedAt: new Date(ms).toISOString(),
    ageMs,
    stale: maxAgeMs !== undefined ? ageMs > maxAgeMs : undefined,
    status: "ok",
  };
}

function unpackInvoke(result: AnswerJoinInvokeResult | Row[]): AnswerJoinInvokeResult {
  return Array.isArray(result) ? { rows: result } : result;
}

type IndexedSource = { status: "ok" | "unavailable" | "forbidden"; index: Map<string, Row[]> };
type UnavailableSource = { id: string; status: "unavailable" | "forbidden"; error?: string };

function emptyFailureResult(
  plan: CompiledAnswerJoinPlan,
  sourceFreshness: Record<string, AnswerJoinFreshness>,
  unavailableSources: UnavailableSource[],
): AnswerJoinRunResult {
  return {
    planId: plan.id,
    digest: plan.digest,
    models: 0,
    records: [],
    summary: {
      total: 0,
      complete: 0,
      partial: 0,
      missing: 0,
      ambiguous: 0,
      unavailable: 1,
      mismatches: 0,
      stale: false,
    },
    freshness: { stale: false, sources: sourceFreshness },
    unavailableSources,
  };
}

function collectLookupKeys(
  anchorRows: Row[],
  matchedByRecord: Array<Map<string, Row>>,
  anchorId: string,
  fromKey: string,
): unknown[] {
  const lookupKeys: unknown[] = [];
  const seenTokens = new Set<string>();
  for (let i = 0; i < anchorRows.length; i += 1) {
    const anchorRow = anchorRows[i];
    const matchedRow = matchedByRecord[i];
    if (!anchorRow || !matchedRow) continue;
    const value = resolveLookupValue(anchorRow, matchedRow, anchorId, fromKey);
    const token = keyToken(value);
    if (token !== undefined && !seenTokens.has(token)) {
      seenTokens.add(token);
      lookupKeys.push(value);
    }
  }
  return lookupKeys;
}

function indexSourceRows(rows: Row[], keyField: string): Map<string, Row[]> {
  const index = new Map<string, Row[]>();
  for (const row of rows) {
    const token = keyToken(readPath(row, keyField));
    if (token === undefined) continue;
    const bucket = index.get(token);
    if (bucket) bucket.push(row);
    else index.set(token, [row]);
  }
  return index;
}

function recordUniqueMatches(
  anchorRows: Row[],
  matchedByRecord: Array<Map<string, Row>>,
  anchorId: string,
  sourceId: string,
  fromKey: string,
  index: Map<string, Row[]>,
): void {
  for (let i = 0; i < anchorRows.length; i += 1) {
    const anchorRow = anchorRows[i];
    const matchedRow = matchedByRecord[i];
    if (!anchorRow || !matchedRow) continue;
    const token = keyToken(resolveLookupValue(anchorRow, matchedRow, anchorId, fromKey));
    const matches = token === undefined ? undefined : index.get(token);
    const single = matches?.length === 1 ? matches[0] : undefined;
    if (single) matchedRow.set(sourceId, single);
  }
}

interface FreshnessState {
  oldestAgeMs?: number;
  newestAgeMs?: number;
  stale: boolean;
  sources: Record<string, AnswerJoinFreshness>;
}

function trackFreshness(state: FreshnessState, sourceId: string, fresh: AnswerJoinFreshness): void {
  state.sources[sourceId] = fresh;
  if (fresh.ageMs !== undefined) {
    state.oldestAgeMs =
      state.oldestAgeMs === undefined ? fresh.ageMs : Math.max(state.oldestAgeMs, fresh.ageMs);
    state.newestAgeMs =
      state.newestAgeMs === undefined ? fresh.ageMs : Math.min(state.newestAgeMs, fresh.ageMs);
  }
  if (fresh.stale) state.stale = true;
}

async function fetchDownstreamSource(
  plan: CompiledAnswerJoinPlan,
  source: Readonly<AnswerJoinSourceSpec>,
  anchorRows: Row[],
  matchedByRecord: Array<Map<string, Row>>,
  invoke: AnswerJoinInvoker,
  options: AnswerJoinRunOptions,
  ctx: {
    now: number;
    maxAgeMs?: number;
    freshness: FreshnessState;
    unavailable: UnavailableSource[];
  },
): Promise<IndexedSource> {
  const perm = checkPermission(
    source.id,
    source.context,
    source.scopes ?? [],
    options.grantedScopes,
    options.allowedContexts,
  );
  if (!perm.ok) {
    ctx.freshness.sources[source.id] = { status: "forbidden" };
    ctx.unavailable.push({ id: source.id, status: "forbidden", error: perm.reason });
    return { status: "forbidden", index: new Map() };
  }
  const fromKey = source.fromKey ?? plan.anchorKey;
  const keys = collectLookupKeys(anchorRows, matchedByRecord, plan.anchorId, fromKey);
  try {
    const raw = unpackInvoke(
      await invoke({
        id: source.id,
        context: source.context,
        operation: source.operation,
        keyField: source.key,
        keys,
        scopes: source.scopes ?? [],
      }),
    );
    trackFreshness(ctx.freshness, source.id, parseFreshness(raw.fetchedAt, ctx.now, ctx.maxAgeMs));
    const index = indexSourceRows(raw.rows, source.key);
    recordUniqueMatches(anchorRows, matchedByRecord, plan.anchorId, source.id, fromKey, index);
    return { status: "ok", index };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.freshness.sources[source.id] = { status: "unavailable" };
    ctx.unavailable.push({ id: source.id, status: "unavailable", error: message });
    return { status: "unavailable", index: new Map() };
  }
}

function mergeProjectedFields(
  sourceId: string,
  projected: Row,
  skipKeys: Set<string>,
  data: Row,
  fieldValues: Map<string, Record<string, unknown>>,
  mismatches: AnswerJoinMismatch[],
): void {
  for (const [field, value] of Object.entries(projected)) {
    if (skipKeys.has(field)) continue;
    const seen = fieldValues.get(field);
    if (!seen) {
      fieldValues.set(field, { [sourceId]: value });
      if (!(field in data)) data[field] = value;
      continue;
    }
    const firstEntry = Object.entries(seen)[0];
    seen[sourceId] = value;
    if (firstEntry && !deepEqual(firstEntry[1], value)) {
      mismatches.push({
        field,
        sources: { ...seen },
        reason: `field '${field}' differs between '${firstEntry[0]}' and '${sourceId}'`,
      });
    }
  }
}

function evaluateCompareRules(
  plan: CompiledAnswerJoinPlan,
  anchorRow: Row,
  matchedRow: Map<string, Row>,
  mismatches: AnswerJoinMismatch[],
): void {
  for (const rule of plan.compare) {
    const left = readSourceRef(rule.left, plan.anchorId, anchorRow, matchedRow);
    const right = readSourceRef(rule.right, plan.anchorId, anchorRow, matchedRow);
    if (left.present && right.present && !deepEqual(left.value, right.value)) {
      mismatches.push({
        field: rule.field ?? `${rule.left} vs ${rule.right}`,
        sources: { [left.source]: left.value, [right.source]: right.value },
        reason: `comparison '${rule.left}' != '${rule.right}'`,
      });
    }
  }
}

function classifyRecordStatus(
  missing: string[],
  ambiguous: string[],
  unavailable: string[],
  matchedCount: number,
): AnswerJoinRecord["status"] {
  if (ambiguous.length > 0) return "ambiguous";
  if (unavailable.length > 0 && matchedCount === 0) return "unavailable";
  if (unavailable.length > 0 || missing.length > 0) {
    return matchedCount === 0 && unavailable.length === 0 ? "missing" : "partial";
  }
  return "complete";
}

function buildAnswerRecord(
  plan: CompiledAnswerJoinPlan,
  anchorRow: Row,
  matchedRow: Map<string, Row>,
  indexed: Map<string, IndexedSource>,
  freshness: Record<string, AnswerJoinFreshness>,
): AnswerJoinRecord {
  const sourceFields: Record<string, Row | Row[] | null> = { [plan.anchorId]: { ...anchorRow } };
  const data: Row = { ...anchorRow };
  const missing: string[] = [];
  const ambiguous: string[] = [];
  const unavailable: string[] = [];
  const mismatches: AnswerJoinMismatch[] = [];
  const fieldValues = new Map<string, Record<string, unknown>>();
  for (const [field, value] of Object.entries(anchorRow)) {
    if (field !== plan.anchorKey) fieldValues.set(field, { [plan.anchorId]: value });
  }
  let matchedCount = 0;
  for (const source of plan.sources) {
    const entry = indexed.get(source.id);
    if (!entry || entry.status !== "ok") {
      sourceFields[source.id] = null;
      unavailable.push(source.id);
      continue;
    }
    const fromKey = source.fromKey ?? plan.anchorKey;
    const token = keyToken(resolveLookupValue(anchorRow, matchedRow, plan.anchorId, fromKey));
    const matches = token === undefined ? undefined : entry.index.get(token);
    if (!matches || matches.length === 0) {
      sourceFields[source.id] = null;
      missing.push(source.id);
    } else if (matches.length > 1) {
      sourceFields[source.id] = matches.map((row) => projectRow(row, source.fields));
      ambiguous.push(source.id);
    } else if (matches[0]) {
      const projected = projectRow(matches[0], source.fields);
      sourceFields[source.id] = projected;
      matchedCount += 1;
      mergeProjectedFields(
        source.id,
        projected,
        new Set([source.key, fromKey]),
        data,
        fieldValues,
        mismatches,
      );
    }
  }
  evaluateCompareRules(plan, anchorRow, matchedRow, mismatches);
  return {
    key: readPath(anchorRow, plan.anchorKey),
    status: classifyRecordStatus(missing, ambiguous, unavailable, matchedCount),
    data,
    sourceFields,
    missing,
    ambiguous,
    unavailable,
    mismatches,
    freshness,
  };
}

/** Run a compiled ID-keyed answer join with permission scoping and full provenance. */
export async function runCompiledAnswerJoin(
  plan: CompiledAnswerJoinPlan,
  invoke: AnswerJoinInvoker,
  options: AnswerJoinRunOptions = {},
): Promise<AnswerJoinRunResult> {
  const now = typeof options.now === "number" ? options.now : Date.now();
  const maxAgeMs = options.maxAgeMs ?? plan.maxAgeMs;
  const freshness: FreshnessState = { stale: false, sources: {} };
  const unavailableSources: UnavailableSource[] = [];

  const anchorPerm = checkPermission(
    plan.anchorId,
    plan.anchorContext,
    plan.anchorScopes,
    options.grantedScopes,
    options.allowedContexts,
  );
  if (!anchorPerm.ok) {
    freshness.sources[plan.anchorId] = { status: "forbidden" };
    unavailableSources.push({ id: plan.anchorId, status: "forbidden", error: anchorPerm.reason });
    return emptyFailureResult(plan, freshness.sources, unavailableSources);
  }

  let anchorRows: Row[];
  try {
    const raw = unpackInvoke(
      await invoke({
        id: plan.anchorId,
        context: plan.anchorContext,
        operation: plan.anchorOperation,
        keyField: plan.anchorKey,
        keys: options.anchorKeys,
        scopes: plan.anchorScopes,
      }),
    );
    anchorRows = raw.rows;
    trackFreshness(freshness, plan.anchorId, parseFreshness(raw.fetchedAt, now, maxAgeMs));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    freshness.sources[plan.anchorId] = { status: "unavailable" };
    unavailableSources.push({ id: plan.anchorId, status: "unavailable", error: message });
    return emptyFailureResult(plan, freshness.sources, unavailableSources);
  }

  const matchedByRecord: Array<Map<string, Row>> = anchorRows.map(() => new Map<string, Row>());
  const indexed = new Map<string, IndexedSource>();
  const ctx = { now, maxAgeMs, freshness, unavailable: unavailableSources };
  for (const source of plan.sources) {
    indexed.set(
      source.id,
      await fetchDownstreamSource(plan, source, anchorRows, matchedByRecord, invoke, options, ctx),
    );
  }

  const records: AnswerJoinRecord[] = [];
  const summary = {
    total: 0,
    complete: 0,
    partial: 0,
    missing: 0,
    ambiguous: 0,
    unavailable: 0,
    mismatches: 0,
    stale: freshness.stale,
  };
  for (let i = 0; i < anchorRows.length; i += 1) {
    const anchorRow = anchorRows[i];
    const matchedRow = matchedByRecord[i];
    if (!anchorRow || !matchedRow) continue;
    const record = buildAnswerRecord(plan, anchorRow, matchedRow, indexed, freshness.sources);
    summary.total += 1;
    summary[record.status] += 1;
    summary.mismatches += record.mismatches.length;
    records.push(record);
  }
  return {
    planId: plan.id,
    digest: plan.digest,
    models: 0,
    records,
    summary,
    freshness,
    unavailableSources,
  };
}

function resolveLookupValue(
  anchorRow: Row,
  matched: Map<string, Row>,
  anchorId: string,
  fromKey: string,
): unknown {
  if (fromKey.includes(".")) {
    const dot = fromKey.indexOf(".");
    const srcId = fromKey.slice(0, dot);
    const field = fromKey.slice(dot + 1);
    const row = srcId === anchorId ? anchorRow : matched.get(srcId);
    return row ? readPath(row, field) : undefined;
  }
  return readPath(anchorRow, fromKey);
}

function readSourceRef(
  ref: string,
  anchorId: string,
  anchorRow: Row,
  matched: Map<string, Row>,
): { source: string; value: unknown; present: boolean } {
  const dot = ref.indexOf(".");
  if (dot === -1) return { source: anchorId, value: anchorRow[ref], present: ref in anchorRow };
  const srcId = ref.slice(0, dot);
  const field = ref.slice(dot + 1);
  const row = srcId === anchorId ? anchorRow : matched.get(srcId);
  if (!row) return { source: srcId, value: undefined, present: false };
  return { source: srcId, value: readPath(row, field), present: field in row };
}
