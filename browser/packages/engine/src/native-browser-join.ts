// browser.join and site.pipe, pure: relational joins over rows from compiled site APIs or any
// dataset, snapshot deltas, and a declarative step runner that never calls a model. The sandbox
// embeds these by source (code-api-demo-claws.ts), so tests run the same code.

type Row = Record<string, unknown>;
type KeyOf = (row: Row) => unknown;
export type JoinOn = string | [string, string] | ((row: Row, side: "left" | "right") => unknown);
export interface JoinOptions {
  on: JoinOn;
  type?: "inner" | "left" | "right" | "full";
  select?: string[] | ((left: Row | null, right: Row | null) => Row);
  delta?: boolean;
}

export interface LiveJoinSourceSpec {
  id: string;
  host?: string;
  context?: string;
  op?: string;
  /** Key field on this source's rows to match against the lookup key. */
  key: string;
  /** Field on the anchor row or `<prevSourceId>.<field>` supplying the lookup key. */
  fromKey?: string;
  /** Permission scopes required to read this source. */
  scopes?: string[];
  /** Fields to project into `sourceFields[id]`. Omit to keep all fields. */
  fields?: string[];
  /** Explicit fetch timestamp (epoch ms or ISO string). */
  fetchedAt?: number | string;
  /** Optional entity label for the rows this source returns (e.g. "order"). */
  entity?: string;
  /**
   * Optional changed-input probes for authorized reads: when the lookup input was changed to
   * `input`, the source returned a row whose key was `rowKey`. A link with at least two probes
   * on distinct inputs, each echoed back by the source, is "verified"; otherwise "inferred".
   */
  probes?: Array<{ input: unknown; rowKey: unknown }>;
}

export interface LiveJoinSourceResult {
  id: string;
  host?: string;
  context?: string;
  status: "ok" | "unavailable" | "forbidden";
  rows?: Row[];
  fetchedAt?: number | string;
  ageMs?: number;
  error?: string;
}

export interface LiveJoinMismatch {
  field: string;
  sources: Record<string, unknown>;
  reason: string;
}

export interface LiveJoinFreshnessEntry {
  fetchedAt?: string | undefined;
  ageMs?: number | undefined;
  stale?: boolean | undefined;
  status: "ok" | "unavailable" | "forbidden";
}

export interface LiveJoinCompareRule {
  left: string;
  right: string;
  field?: string;
}

export interface LiveJoinOptions {
  anchorKey: string;
  anchorSource?: string;
  /** Optional entity label for anchor rows (e.g. "order"). */
  anchorEntity?: string;
  anchorFetchedAt?: number | string;
  grantedScopes?: string[];
  allowedContexts?: string[];
  sources: LiveJoinSourceSpec[];
  compare?: LiveJoinCompareRule[];
  now?: number;
  maxAgeMs?: number;
}

export interface LiveJoinRecord {
  key: unknown;
  status: "complete" | "partial" | "missing" | "ambiguous" | "unavailable";
  data: Row;
  sourceFields: Record<string, Row | Row[] | null>;
  missing: string[];
  ambiguous: string[];
  unavailable: string[];
  mismatches: LiveJoinMismatch[];
  freshness: Record<string, LiveJoinFreshnessEntry>;
  /** Additive: output→input links that resolved for this record, with basis and evidence. */
  links: LiveJoinLink[];
}

export interface LiveJoinLink {
  /** Producer source id (or the anchor source id) and the output field read. */
  from: string;
  fromField: string;
  /** Consumer source id and its input key field. */
  to: string;
  toField: string;
  key: unknown;
  entity?: string | undefined;
  fromEntity?: string | undefined;
  basis: "inferred" | "verified";
  evidence: {
    fetchedAt?: string | undefined;
    ageMs?: number | undefined;
    stale?: boolean | undefined;
    recordStatus: LiveJoinRecord["status"];
    mismatchFields: string[];
    probes: number;
  };
}

export interface LiveJoinSummary {
  total: number;
  complete: number;
  partial: number;
  missing: number;
  ambiguous: number;
  unavailable: number;
  mismatches: number;
  stale: boolean;
}

export interface LiveJoinResult {
  records: LiveJoinRecord[];
  summary: LiveJoinSummary;
  freshness: {
    oldestAgeMs?: number | undefined;
    newestAgeMs?: number | undefined;
    stale: boolean;
    sources: Record<string, LiveJoinFreshnessEntry>;
  };
  unavailableSources: Array<{ id: string; status: "unavailable" | "forbidden"; error?: string }>;
  /** Additive: sorted field names seen per readable source, for drift checks. */
  shapes: Record<string, string[]>;
  models: 0;
}

// Compares a fresh live join against a prior run's shapes. A source whose field set changed
// invalidates every link touching it (basis becomes "stale"), and the consumers fed by it
// (later sources keyed from it, and records) are diagnosed. Read-only and pure.
export function diagnoseLinkDrift(
  result: LiveJoinResult,
  priorShapes: Record<string, string[]>,
): {
  drifted: Array<{ source: string; added: string[]; removed: string[] }>;
  invalidatedLinks: Array<Omit<LiveJoinLink, "basis"> & { basis: "stale"; reason: string }>;
  affectedConsumers: string[];
} {
  const drifted: Array<{ source: string; added: string[]; removed: string[] }> = [];
  for (const [source, prior] of Object.entries(priorShapes)) {
    const now = result.shapes[source];
    if (!now) continue;
    const added = now.filter((f) => !prior.includes(f));
    const removed = prior.filter((f) => !now.includes(f));
    if (added.length || removed.length) drifted.push({ source, added, removed });
  }
  const bad = new Set(drifted.map((d) => d.source));
  // Propagate drift downstream along producer -> consumer links so transitive consumers are diagnosed.
  const affected = new Set(bad);
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of result.records) {
      for (const link of record.links) {
        if (affected.has(link.from) && !affected.has(link.to)) {
          affected.add(link.to);
          grew = true;
        }
      }
    }
  }
  const seen = new Set<string>();
  const invalidatedLinks: Array<Omit<LiveJoinLink, "basis"> & { basis: "stale"; reason: string }> =
    [];
  const consumers = new Set<string>();
  for (const record of result.records) {
    for (const link of record.links) {
      if (!affected.has(link.from) && !affected.has(link.to)) continue;
      const id = link.from + "." + link.fromField + ">" + link.to + "." + link.toField;
      consumers.add(link.to);
      if (seen.has(id)) continue;
      seen.add(id);
      const cause = bad.has(link.from)
        ? link.from
        : bad.has(link.to)
          ? link.to
          : link.from;
      invalidatedLinks.push({
        ...link,
        basis: "stale",
        reason: bad.has(cause)
          ? "shape of '" + cause + "' drifted"
          : "upstream shape of '" + cause + "' drifted",
      });
    }
  }
  return { drifted, invalidatedLinks, affectedConsumers: [...consumers] };
}

export function isNameOnlyJoinKey(key: string): boolean {
  const leaf = key.split(".").pop() ?? key;
  return /^(?:customer_?name|buyer_?name|client_?name|recipient_?name|full_?name|first_?name|last_?name|display_?name|user_?name|name)$/i.test(
    leaf.trim(),
  );
}

export function assertSafeJoinKey(key: unknown, label = "join key"): string {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("INVALID_INPUT: " + label + " must be a non-empty key name");
  }
  if (isNameOnlyJoinKey(key)) {
    throw new Error(
      "INVALID_INPUT: " +
        label +
        " '" +
        key +
        "' cannot match by customer name alone; use a stable ID key",
    );
  }
  return key;
}

export function isSourcePermitted(
  source: Pick<LiveJoinSourceSpec, "id" | "host" | "context" | "scopes">,
  grantedScopes?: readonly string[],
  allowedContexts?: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const ctx = source.context ?? source.host;
  if (Array.isArray(allowedContexts)) {
    if (!ctx || !allowedContexts.includes(ctx)) {
      return {
        ok: false,
        reason:
          "PERMISSION_DENIED: source '" +
          source.id +
          "' context '" +
          String(ctx ?? "") +
          "' is outside allowedContexts",
      };
    }
  }
  if (Array.isArray(source.scopes) && source.scopes.length > 0) {
    if (!Array.isArray(grantedScopes)) {
      return {
        ok: false,
        reason:
          "PERMISSION_DENIED: source '" +
          source.id +
          "' requires scopes [" +
          source.scopes.join(", ") +
          "]",
      };
    }
    const missing = source.scopes.filter((scope) => !grantedScopes.includes(scope));
    if (missing.length > 0) {
      return {
        ok: false,
        reason:
          "PERMISSION_DENIED: source '" +
          source.id +
          "' missing required scope(s): " +
          missing.join(", "),
      };
    }
  }
  return { ok: true };
}

export function joinKeys(on: JoinOn): [KeyOf, KeyOf] {
  const pick =
    (name: string): KeyOf =>
    (row) =>
      name
        .split(".")
        .reduce<unknown>((value, part) => (value == null ? value : (value as Row)[part]), row);
  if (typeof on === "function") return [(row) => on(row, "left"), (row) => on(row, "right")];
  if (Array.isArray(on) && on.length === 2 && on.every((part) => typeof part === "string")) {
    assertSafeJoinKey(on[0], "left join key");
    assertSafeJoinKey(on[1], "right join key");
    return [pick(on[0]), pick(on[1])];
  }
  if (typeof on === "string" && on) {
    assertSafeJoinKey(on, "join key");
    return [pick(on), pick(on)];
  }
  throw new Error("INVALID_INPUT: join needs on: a key name, [leftKey, rightKey] or a function");
}

export function joinKeyText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "object" ? JSON.stringify(value) : typeof value + ":" + String(value);
}

export function joinRows(left: unknown, right: unknown, options: JoinOptions): unknown {
  if (!Array.isArray(left) || !Array.isArray(right))
    throw new Error("INVALID_INPUT: browser.join takes two arrays of rows");
  if (!options || typeof options !== "object")
    throw new Error("INVALID_INPUT: browser.join needs {on}");
  const [leftKey, rightKey] = joinKeys(options.on);
  if (options.delta === true) return joinDelta(left as Row[], right as Row[], leftKey, rightKey);
  const type = options.type ?? "inner";
  if (!["inner", "left", "right", "full"].includes(type))
    throw new Error("INVALID_INPUT: join type is inner, left, right or full, not " + String(type));
  const index = new Map<string, Row[]>();
  for (const row of right as Row[]) {
    const key = joinKeyText(rightKey(row));
    if (key === undefined) continue;
    const bucket = index.get(key);
    if (bucket) bucket.push(row);
    else index.set(key, [row]);
  }
  const used = new Set<Row>();
  const out: Row[] = [];
  const emit = (a: Row | null, b: Row | null): void => {
    out.push(joinSelect(a, b, options.select));
  };
  for (const row of left as Row[]) {
    const key = joinKeyText(leftKey(row));
    const matches = key === undefined ? undefined : index.get(key);
    if (matches && matches.length) {
      for (const match of matches) {
        used.add(match);
        emit(row, match);
      }
    } else if (type === "left" || type === "full") emit(row, null);
  }
  if (type === "right" || type === "full")
    for (const row of right as Row[]) if (!used.has(row)) emit(null, row);
  return out;
}

export function joinSelect(
  left: Row | null,
  right: Row | null,
  select?: JoinOptions["select"],
): Row {
  if (typeof select === "function") return select(left, right);
  const merged: Row = { ...(right ?? {}), ...(left ?? {}) };
  if (left && right)
    for (const [name, value] of Object.entries(right))
      if (name in left && left[name] !== value) merged["right_" + name] = value;
  if (!Array.isArray(select)) return merged;
  const picked: Row = {};
  for (const name of select) if (name in merged) picked[name] = merged[name];
  return picked;
}

// The rows in `before` (left) against `after` (right) by key: what a re-run of a source added,
// removed or changed. Deep-equal by JSON, so key order inside objects is part of identity.
export function joinDelta(before: Row[], after: Row[], beforeKey: KeyOf, afterKey: KeyOf): unknown {
  const stable = (value: unknown): string =>
    JSON.stringify(value, (_key, inner: unknown) =>
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(Object.entries(inner as Row).sort(([a], [b]) => (a < b ? -1 : 1)))
        : inner,
    );
  const old = new Map<string, Row>();
  for (const row of before) {
    const key = joinKeyText(beforeKey(row));
    if (key !== undefined) old.set(key, row);
  }
  const added: Row[] = [];
  const changed: { key: unknown; before: Row; after: Row; fields: string[] }[] = [];
  const unchanged: Row[] = [];
  const seen = new Set<string>();
  for (const row of after) {
    const raw = afterKey(row);
    const key = joinKeyText(raw);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    const prior = old.get(key);
    if (!prior) added.push(row);
    else if (stable(prior) === stable(row)) unchanged.push(row);
    else {
      const fields = [...new Set([...Object.keys(prior), ...Object.keys(row)])].filter(
        (name) => stable(prior[name]) !== stable(row[name]),
      );
      changed.push({ key: raw, before: prior, after: row, fields });
    }
  }
  const removed = [...old.entries()].filter(([key]) => !seen.has(key)).map(([, row]) => row);
  return {
    added,
    removed,
    changed,
    unchanged,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
    },
  };
}

// One transform step of site.pipe over the current rows. Source and sink steps are async and
// live in the sandbox glue; everything here is synchronous and model-free.
export function pipeTransform(rows: unknown, step: Row, join: typeof joinRows): unknown {
  const list = Array.isArray(rows) ? (rows as Row[]) : rows == null ? [] : [rows as Row];
  const kind = Object.keys(step).find((name) =>
    ["map", "filter", "dedupe", "sort", "limit", "pick", "flat"].includes(name),
  );
  const fn = (value: unknown, label: string): ((row: Row, index: number) => unknown) => {
    if (typeof value === "function") return value as (row: Row, index: number) => unknown;
    if (typeof value === "string" && label !== "map") return (row) => joinKeys(value)[0](row);
    if (value && typeof value === "object" && label === "filter")
      return (row) =>
        Object.entries(value as Row).every(([name, want]) => joinKeys(name)[0](row) === want);
    throw new Error("INVALID_INPUT: site.pipe " + label + " needs a function");
  };
  if (kind === "map") return list.map(fn(step.map, "map"));
  if (kind === "filter")
    return list.filter((row, index) => Boolean(fn(step.filter, "filter")(row, index)));
  if (kind === "pick") return list.map((row) => joinSelect(row, null, step.pick as string[]));
  if (kind === "flat") return list.flat(Number(step.flat) || 1);
  if (kind === "limit") return list.slice(0, Math.max(0, Number(step.limit) || 0));
  if (kind === "dedupe") {
    const key =
      step.dedupe === true ? (row: Row) => JSON.stringify(row) : fn(step.dedupe, "dedupe");
    const seen = new Set<string>();
    return list.filter((row, index) => {
      const text = joinKeyText(key(row, index)) ?? JSON.stringify(row);
      if (seen.has(text)) return false;
      seen.add(text);
      return true;
    });
  }
  if (kind === "sort") {
    const spec = typeof step.sort === "string" ? { by: step.sort } : (step.sort as Row);
    const key = fn(spec.by, "sort");
    const sign = spec.desc === true || spec.order === "desc" ? -1 : 1;
    return list
      .map((row, index) => ({ row, index, key: key(row, index) as number | string }))
      .sort((a, b) => (a.key < b.key ? -sign : a.key > b.key ? sign : a.index - b.index))
      .map((entry) => entry.row);
  }
  if (step.join && typeof step.join === "object") {
    const spec = step.join as Row & JoinOptions;
    return join(list, spec.with as unknown, spec);
  }
  throw new Error(
    "INVALID_INPUT: site.pipe step must be one of call, from, map, filter, join, dedupe, sort, limit, pick, flat, to; got " +
      JSON.stringify(Object.keys(step)),
  );
}

// The live viewer sink of site.pipe ({to: {view}}): only a loopback push URL, so a pipe can never
// send rows to another machine.
export function pipeViewTarget(view: unknown): {
  url: string;
  token: string | undefined;
  title: string | undefined;
} {
  const spec = (typeof view === "string" ? { url: view } : (view ?? {})) as Row;
  let parsed: URL;
  try {
    parsed = new URL(String(spec.url ?? ""));
  } catch {
    throw new Error(
      "INVALID_INPUT: site.pipe {to: {view}} needs a push URL like http://127.0.0.1:<port>/push",
    );
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "http:" || !loopback || parsed.username || parsed.password)
    throw new Error(
      "INVALID_INPUT: site.pipe views must be http://127.0.0.1 or http://localhost, not " +
        parsed.origin,
    );
  if (parsed.pathname === "/" || parsed.pathname === "") parsed.pathname = "/push";
  return {
    url: parsed.href,
    token: typeof spec.token === "string" ? spec.token : undefined,
    title: typeof spec.title === "string" ? spec.title : undefined,
  };
}

// Multi-source keyed join across separate authenticated contexts with permission scoping,
// freshness metadata, source attribution, mismatch preservation, and explicit distinction
// between missing (no-match) and unavailable/forbidden sources.
export function liveJoinRows(
  anchor: unknown,
  sourceResults: Record<string, LiveJoinSourceResult>,
  options: LiveJoinOptions,
): LiveJoinResult {
  if (!Array.isArray(anchor)) {
    throw new Error("INVALID_INPUT: liveJoin expects an array of anchor rows");
  }
  if (!options || typeof options !== "object" || !Array.isArray(options.sources)) {
    throw new Error("INVALID_INPUT: liveJoin needs {anchorKey, sources}");
  }
  const anchorKey = assertSafeJoinKey(options.anchorKey, "anchorKey");
  for (const source of options.sources) {
    assertSafeJoinKey(source.key, "source '" + source.id + "' key");
    if (source.fromKey !== undefined) {
      assertSafeJoinKey(source.fromKey, "source '" + source.id + "' fromKey");
    }
  }

  const pickPath = (row: Row | null | undefined, path: string): unknown =>
    path
      .split(".")
      .reduce<unknown>(
        (value, part) =>
          value == null || typeof value !== "object" ? undefined : (value as Row)[part],
        row,
      );

  const projectFields = (row: Row, fields?: string[]): Row => {
    if (!Array.isArray(fields) || fields.length === 0) return { ...row };
    const out: Row = {};
    for (const field of fields) if (field in row) out[field] = row[field];
    return out;
  };

  const valuesEqual = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
    return JSON.stringify(a) === JSON.stringify(b);
  };

  const now = typeof options.now === "number" ? options.now : Date.now();
  const maxAgeMs = typeof options.maxAgeMs === "number" ? options.maxAgeMs : undefined;
  const parseTime = (value: number | string | undefined): { iso?: string; ageMs?: number } => {
    if (value === undefined) return {};
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) return {};
    return { iso: new Date(ms).toISOString(), ageMs: Math.max(0, now - ms) };
  };

  const anchorSourceId = options.anchorSource ?? "anchor";
  const sourceFreshness: Record<string, LiveJoinFreshnessEntry> = {};
  const anchorTime = parseTime(options.anchorFetchedAt);
  const anchorFresh: LiveJoinFreshnessEntry = {
    fetchedAt: anchorTime.iso,
    ageMs: anchorTime.ageMs,
    stale:
      maxAgeMs !== undefined && anchorTime.ageMs !== undefined
        ? anchorTime.ageMs > maxAgeMs
        : undefined,
    status: "ok",
  };
  sourceFreshness[anchorSourceId] = anchorFresh;

  const unavailableSources: Array<{
    id: string;
    status: "unavailable" | "forbidden";
    error?: string;
  }> = [];
  const indexedSources = new Map<
    string,
    { status: "ok" | "unavailable" | "forbidden"; index: Map<string, Row[]> }
  >();

  let oldestAgeMs: number | undefined = anchorTime.ageMs;
  let newestAgeMs: number | undefined = anchorTime.ageMs;
  let anyStale = Boolean(anchorFresh.stale);

  for (const source of options.sources) {
    const permission = isSourcePermitted(source, options.grantedScopes, options.allowedContexts);
    const provided = sourceResults[source.id];
    if (!permission.ok) {
      unavailableSources.push({ id: source.id, status: "forbidden", error: permission.reason });
      sourceFreshness[source.id] = { status: "forbidden" };
      indexedSources.set(source.id, { status: "forbidden", index: new Map() });
      continue;
    }
    if (!provided || provided.status !== "ok") {
      const status = provided?.status === "forbidden" ? "forbidden" : "unavailable";
      unavailableSources.push({
        id: source.id,
        status,
        error: provided?.error ?? "source '" + source.id + "' is unavailable",
      });
      sourceFreshness[source.id] = { status };
      indexedSources.set(source.id, { status, index: new Map() });
      continue;
    }
    const time = parseTime(provided.fetchedAt ?? source.fetchedAt);
    const ageMs = typeof provided.ageMs === "number" ? provided.ageMs : time.ageMs;
    const stale = maxAgeMs !== undefined && ageMs !== undefined ? ageMs > maxAgeMs : undefined;
    if (ageMs !== undefined) {
      oldestAgeMs = oldestAgeMs === undefined ? ageMs : Math.max(oldestAgeMs, ageMs);
      newestAgeMs = newestAgeMs === undefined ? ageMs : Math.min(newestAgeMs, ageMs);
    }
    if (stale) anyStale = true;
    sourceFreshness[source.id] = { fetchedAt: time.iso, ageMs, stale, status: "ok" };

    const index = new Map<string, Row[]>();
    const rows = Array.isArray(provided.rows) ? provided.rows : [];
    for (const row of rows) {
      const key = joinKeyText(pickPath(row, source.key));
      if (key === undefined) continue;
      const bucket = index.get(key);
      if (bucket) bucket.push(row);
      else index.set(key, [row]);
    }
    indexedSources.set(source.id, { status: "ok", index });
  }

  const shapes: Record<string, string[]> = {};
  for (const source of options.sources) {
    const provided = sourceResults[source.id];
    if (!provided || provided.status !== "ok" || !Array.isArray(provided.rows)) continue;
    const fields = new Set<string>();
    for (const row of provided.rows) {
      if (row && typeof row === "object") for (const f of Object.keys(row)) fields.add(f);
    }
    shapes[source.id] = [...fields].sort();
  }

  const records: LiveJoinRecord[] = [];
  const summary: LiveJoinSummary = {
    total: 0,
    complete: 0,
    partial: 0,
    missing: 0,
    ambiguous: 0,
    unavailable: 0,
    mismatches: 0,
    stale: anyStale,
  };

  for (const anchorRow of anchor as Row[]) {
    const keyVal = pickPath(anchorRow, anchorKey);
    const sourceFields: Record<string, Row | Row[] | null> = {
      [anchorSourceId]: { ...anchorRow },
    };
    const matchedSingle = new Map<string, Row>();
    const missing: string[] = [];
    const ambiguous: string[] = [];
    const unavailable: string[] = [];
    const mismatches: LiveJoinMismatch[] = [];
    const data: Row = { ...anchorRow };
    const pendingLinks: Array<Omit<LiveJoinLink, "evidence"> & { sourceId: string }> = [];
    const seenFieldValues = new Map<string, Record<string, unknown>>();
    for (const [field, value] of Object.entries(anchorRow)) {
      if (field === anchorKey) continue;
      seenFieldValues.set(field, { [anchorSourceId]: value });
    }

    let matchedCount = 0;
    let prevSourceId: string | undefined;

    for (const source of options.sources) {
      const entry = indexedSources.get(source.id)!;
      if (entry.status !== "ok") {
        sourceFields[source.id] = null;
        unavailable.push(source.id);
        continue;
      }

      const fromKey = source.fromKey ?? anchorKey;
      let lookupValue: unknown;
      let linkFrom = anchorSourceId;
      let linkFromField = fromKey;
      if (fromKey.includes(".")) {
        const dot = fromKey.indexOf(".");
        const refSource = fromKey.slice(0, dot);
        const refField = fromKey.slice(dot + 1);
        linkFrom = refSource;
        linkFromField = refField;
        const refRow = refSource === anchorSourceId ? anchorRow : matchedSingle.get(refSource);
        lookupValue = refRow ? pickPath(refRow, refField) : undefined;
      } else if (fromKey in anchorRow) {
        lookupValue = pickPath(anchorRow, fromKey);
      } else if (prevSourceId && matchedSingle.has(prevSourceId)) {
        lookupValue = pickPath(matchedSingle.get(prevSourceId)!, fromKey);
        linkFrom = prevSourceId;
      }

      const lookupKey = joinKeyText(lookupValue);
      const matches = lookupKey === undefined ? undefined : entry.index.get(lookupKey);
      if (!matches || matches.length === 0) {
        sourceFields[source.id] = null;
        missing.push(source.id);
        continue;
      }
      if (matches.length > 1) {
        sourceFields[source.id] = matches.map((row) => projectFields(row, source.fields));
        ambiguous.push(source.id);
        continue;
      }

      const matched = matches[0]!;
      const fromEntity =
        linkFrom === anchorSourceId
          ? options.anchorEntity
          : options.sources.find((x) => x.id === linkFrom)?.entity;
      pendingLinks.push({
        sourceId: source.id,
        from: linkFrom,
        fromField: linkFromField,
        to: source.id,
        toField: source.key,
        key: lookupValue,
        entity: source.entity,
        fromEntity,
        basis: "inferred",
      });
      const projected = projectFields(matched, source.fields);
      sourceFields[source.id] = projected;
      matchedSingle.set(source.id, matched);
      prevSourceId = source.id;
      matchedCount += 1;

      for (const [field, value] of Object.entries(projected)) {
        if (field === source.key || field === fromKey) continue;
        const seen = seenFieldValues.get(field);
        if (!seen) {
          seenFieldValues.set(field, { [source.id]: value });
          if (!(field in data)) data[field] = value;
        } else {
          const priorEntry = Object.entries(seen)[0];
          seen[source.id] = value;
          if (priorEntry && !valuesEqual(priorEntry[1], value)) {
            mismatches.push({
              field,
              sources: { ...seen },
              reason:
                "field '" +
                field +
                "' differs between '" +
                priorEntry[0] +
                "' and '" +
                source.id +
                "'",
            });
          }
        }
      }
    }

    if (Array.isArray(options.compare)) {
      for (const rule of options.compare) {
        const readRef = (ref: string): { source: string; value: unknown; present: boolean } => {
          const dot = ref.indexOf(".");
          if (dot === -1)
            return { source: anchorSourceId, value: anchorRow[ref], present: ref in anchorRow };
          const src = ref.slice(0, dot);
          const field = ref.slice(dot + 1);
          const row = src === anchorSourceId ? anchorRow : matchedSingle.get(src);
          if (!row) return { source: src, value: undefined, present: false };
          return { source: src, value: pickPath(row, field), present: field in row };
        };
        const left = readRef(rule.left);
        const right = readRef(rule.right);
        if (left.present && right.present && !valuesEqual(left.value, right.value)) {
          mismatches.push({
            field: rule.field ?? rule.left + " vs " + rule.right,
            sources: { [left.source]: left.value, [right.source]: right.value },
            reason: "comparison '" + rule.left + "' != '" + rule.right + "'",
          });
        }
      }
    }

    let status: LiveJoinRecord["status"];
    if (ambiguous.length > 0) status = "ambiguous";
    else if (unavailable.length > 0 && matchedCount === 0) status = "unavailable";
    else if (unavailable.length > 0 || missing.length > 0) {
      status = matchedCount === 0 && unavailable.length === 0 ? "missing" : "partial";
    } else status = "complete";

    summary.total += 1;
    summary[status] += 1;
    summary.mismatches += mismatches.length;

    const links: LiveJoinLink[] = pendingLinks.map(({ sourceId, ...link }) => {
      const spec = options.sources.find((x) => x.id === sourceId)!;
      const probes = Array.isArray(spec.probes) ? spec.probes : [];
      const echoed = probes.filter((p) => {
        const inputKey = joinKeyText(p?.input);
        return inputKey !== undefined && inputKey === joinKeyText(p?.rowKey);
      });
      const distinct = new Set(echoed.map((p) => joinKeyText(p.input)));
      const fresh = sourceFreshness[sourceId];
      return {
        ...link,
        basis: echoed.length === probes.length && distinct.size >= 2 ? "verified" : "inferred",
        evidence: {
          fetchedAt: fresh?.fetchedAt,
          ageMs: fresh?.ageMs,
          stale: fresh?.stale,
          recordStatus: status,
          mismatchFields: mismatches.map((m) => m.field),
          probes: probes.length,
        },
      };
    });

    records.push({
      key: keyVal,
      status,
      data,
      sourceFields,
      missing,
      ambiguous,
      unavailable,
      mismatches,
      freshness: sourceFreshness,
      links,
    });
  }

  return {
    records,
    summary,
    freshness: {
      oldestAgeMs,
      newestAgeMs,
      stale: anyStale,
      sources: sourceFreshness,
    },
    unavailableSources,
    shapes,
    models: 0,
  };
}
