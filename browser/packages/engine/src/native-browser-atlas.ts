// page.atlas() / page.diff() and the bundle GraphQL harvester, pure. Each function is embedded
// in the sandbox by source (code-api-atlas.ts), so they must stay self-contained: no imports,
// and they may call only the other functions of this file by name (plus the ATLAS_* constants
// the sandbox prelude defines from the exports below). Reused, not reinvented: the harvest
// regexes mirror site-mapper's graphql-queryid.ts pair/path patterns (the page-side twin, since
// the sandbox cannot import), the rotated-failure test mirrors bundle-heal's healable family,
// and the diff walk keeps __diff's matching (code-api-profiles.ts) with values bounded so a
// delta can never blow the token budget it exists to save.

export const ATLAS_MAX_BYTES = 1536;
export const ATLAS_MAX_TEXT_CHARS = 1_000_000;
export const ATLAS_MAX_TEXTS = 40;
export const ATLAS_MAX_HARVEST = 100;
export const ATLAS_MAX_DIFF = 25;
export const ATLAS_MAX_VIEWPORT = 40;

export interface AtlasControl {
  role?: unknown;
  name?: unknown;
  r?: unknown;
  n?: unknown;
}

export interface AtlasEndpoint {
  method?: unknown;
  m?: unknown;
  path?: unknown;
  url?: unknown;
  p?: unknown;
  keys?: unknown;
  k?: unknown;
}

export interface AtlasStore {
  kind?: unknown;
  k?: unknown;
  keys?: unknown;
}

export interface AtlasFacets {
  url?: unknown;
  title?: unknown;
  controls?: AtlasControl[];
  endpoints?: AtlasEndpoint[];
  gqlOps?: unknown[];
  gql?: unknown[];
  stores?: AtlasStore[];
  fw?: unknown[];
  headers?: unknown[];
}

export interface Atlas {
  url?: string;
  title?: string;
  controls?: { r: string; n: string }[];
  endpoints?: { m: string; p: string; k: string[] }[];
  gql?: string[];
  stores?: { kind: string; keys: string[] }[];
  fw?: string[];
  headers?: string[];
}

export interface HarvestedOp {
  op: string;
  queryId?: string;
  hash?: string;
}

export interface GqlCallShape {
  url: string;
  method?: string;
  json?: unknown;
}

export const OBJECT_KEYS = 8;

export function atlasSlice(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export function atlasCleanList(values: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = atlasSlice(typeof value === "string" ? value : String(value ?? ""), maxLen);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Rough UTF-8 byte count (non-ASCII counts double): an over-estimate is safe for the budget. */
export function atlasBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) bytes += text.charCodeAt(i) > 127 ? 2 : 1;
  return bytes;
}

/** Origin plus pathname only: a query string can carry a live session token, so it never shows. */
export function atlasUrl(raw: unknown): string {
  const text = atlasSlice(raw, 2000);
  try {
    const parsed = new URL(text);
    return (parsed.origin + parsed.pathname).slice(0, 160);
  } catch {
    return text.split(/[?#]/)[0]?.slice(0, 160) ?? "";
  }
}

export function atlasControlsOf(
  values: AtlasControl[] | undefined,
  cap: number,
): { r: string; n: string }[] {
  if (!Array.isArray(values)) return [];
  const out: { r: string; n: string }[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const entry = (value ?? {}) as AtlasControl;
    const role = atlasSlice(entry.role ?? entry.r, 24);
    const name = atlasSlice(entry.name ?? entry.n, 48)
      .replace(/\s+/g, " ")
      .trim();
    if (!name) continue;
    const key = role + "|" + name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ r: role || "?", n: name });
    if (out.length >= cap) break;
  }
  return out;
}

export function atlasEndpointsOf(
  values: AtlasEndpoint[] | undefined,
  cap: number,
  keyCap: number,
): { m: string; p: string; k: string[] }[] {
  if (!Array.isArray(values)) return [];
  const out: { m: string; p: string; k: string[] }[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const entry = (value ?? {}) as AtlasEndpoint;
    const method = atlasSlice(entry.method ?? entry.m, 8).toUpperCase() || "GET";
    const path = atlasUrl(entry.path ?? entry.p ?? entry.url).slice(0, 110);
    if (!path) continue;
    const key = method + " " + path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      m: method,
      p: path,
      k: atlasCleanList(entry.keys ?? entry.k, keyCap, 28),
    });
    if (out.length >= cap) break;
  }
  return out;
}

export function atlasStoresOf(
  values: AtlasStore[] | undefined,
  cap: number,
  keyCap: number,
): { kind: string; keys: string[] }[] {
  if (!Array.isArray(values)) return [];
  const out: { kind: string; keys: string[] }[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const entry = (value ?? {}) as AtlasStore;
    const kind = atlasSlice(entry.kind ?? entry.k, 24);
    if (!kind || seen.has(kind)) continue;
    seen.add(kind);
    out.push({ kind, keys: atlasCleanList(entry.keys, keyCap, 36) });
    if (out.length >= cap) break;
  }
  return out;
}

export interface AtlasCaps {
  controls: number;
  endpoints: number;
  keys: number;
  stores: number;
  storeKeys: number;
  headers: number;
  gql: number;
}

export function atlasBuild(facets: AtlasFacets, caps: AtlasCaps): Atlas {
  const url = atlasUrl(facets.url);
  const title = atlasSlice(facets.title, 80).replace(/\s+/g, " ").trim();
  const controls = atlasControlsOf(facets.controls, caps.controls);
  const endpoints = atlasEndpointsOf(facets.endpoints, caps.endpoints, caps.keys);
  const gql = atlasCleanList(facets.gqlOps ?? facets.gql, caps.gql, 48);
  const stores = atlasStoresOf(facets.stores, caps.stores, caps.storeKeys);
  const fw = atlasCleanList(facets.fw, 6, 28);
  const headers = atlasCleanList(facets.headers, caps.headers, 48)
    .map((name) => name.toLowerCase())
    .filter((name) => /^[a-z0-9-]+$/.test(name));
  return {
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    ...(controls.length ? { controls } : {}),
    ...(endpoints.length ? { endpoints } : {}),
    ...(gql.length ? { gql } : {}),
    ...(stores.length ? { stores } : {}),
    ...(fw.length ? { fw } : {}),
    ...(headers.length ? { headers } : {}),
  };
}

export const ATLAS_CAPS_LADDER: AtlasCaps[] = [
  { controls: 16, endpoints: 12, keys: 8, stores: 8, storeKeys: 10, headers: 12, gql: 10 },
  { controls: 10, endpoints: 8, keys: 5, stores: 6, storeKeys: 6, headers: 8, gql: 8 },
  { controls: 6, endpoints: 5, keys: 4, stores: 4, storeKeys: 4, headers: 6, gql: 6 },
  { controls: 3, endpoints: 3, keys: 3, stores: 3, storeKeys: 3, headers: 4, gql: 4 },
  { controls: 2, endpoints: 2, keys: 2, stores: 2, storeKeys: 2, headers: 0, gql: 3 },
  { controls: 1, endpoints: 1, keys: 1, stores: 1, storeKeys: 1, headers: 0, gql: 0 },
];

/**
 * One bounded X-Ray of a page from assembled facets. Header inputs are NAMES only (the caller
 * passes names; values are never read here). The result's JSON is at most ATLAS_MAX_BYTES,
 * reached by walking the caps ladder down, never by cutting mid-string.
 */
export function atlasOf(facets: AtlasFacets): Atlas {
  const input = facets && typeof facets === "object" ? facets : {};
  let built: Atlas = {};
  for (const caps of ATLAS_CAPS_LADDER) {
    built = atlasBuild(input, caps);
    if (atlasBytes(JSON.stringify(built)) <= ATLAS_MAX_BYTES) return built;
  }
  return built;
}

/** A diff value that cannot blow the budget: strings, arrays and objects shallow-capped. */
export function atlasBoundValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 120 ? value.slice(0, 119) + "…" : value;
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth > 3) return "[deep]";
  if (Array.isArray(value))
    return value.slice(0, 4).map((item) => atlasBoundValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, OBJECT_KEYS))
    out[key] = atlasBoundValue((value as Record<string, unknown>)[key], depth + 1);
  return out;
}

export interface AtlasDelta {
  added: { path: string; value: unknown }[];
  removed: { path: string; value: unknown }[];
  changed: { path: string; from: unknown; to: unknown }[];
}

export function atlasKeyOf(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  const key = record.id ?? record.url ?? record.href ?? record.key;
  return key === undefined || key === null ? undefined : String(key);
}

export function atlasKeyed(list: unknown[]): boolean {
  if (!list.length) return false;
  const keys = list.map(atlasKeyOf);
  return keys.every((key) => key !== undefined) && new Set(keys).size === keys.length;
}

export function atlasJoin(path: string, part: string | number): string {
  if (typeof part === "number") return path + "[" + part + "]";
  if (part.startsWith("[")) return path + part;
  return path ? path + "." + part : part;
}

/**
 * What differs between two JSON shapes, and nothing else: {added, removed, changed}, each
 * capped, values bounded. Arrays of records match by id/url/href/key (as __diff and
 * browser.changes do), else by index; multi-line strings compare line by line. A missing
 * baseline (undefined) reports the new shape as added, capped the same way.
 */
export function atlasDiffOf(before: unknown, after: unknown, max = ATLAS_MAX_DIFF): AtlasDelta {
  const cap = Math.max(1, Math.min(Number(max) || ATLAS_MAX_DIFF, 100));
  const added: AtlasDelta["added"] = [];
  const removed: AtlasDelta["removed"] = [];
  const changed: AtlasDelta["changed"] = [];
  const room = (): boolean => added.length + removed.length + changed.length < cap * 3;
  function walk(x: unknown, y: unknown, path: string): void {
    if (!room()) return;
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (typeof x === "string" && typeof y === "string" && (x.includes("\n") || y.includes("\n"))) {
      const left = x.split("\n");
      const right = y.split("\n");
      for (const line of right)
        if (!left.includes(line) && added.length < cap)
          added.push({ path, value: atlasBoundValue(line) });
      for (const line of left)
        if (!right.includes(line) && removed.length < cap)
          removed.push({ path, value: atlasBoundValue(line) });
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (atlasKeyed(x) && atlasKeyed(y)) {
        const prior = new Map(x.map((item) => [String(atlasKeyOf(item)), item]));
        const now = new Map(y.map((item) => [String(atlasKeyOf(item)), item]));
        for (const [key, item] of now)
          if (prior.has(key)) walk(prior.get(key), item, atlasJoin(path, "[" + key + "]"));
          else if (added.length < cap)
            added.push({
              path: atlasJoin(path, "[" + key + "]"),
              value: atlasBoundValue(item),
            });
        for (const [key, item] of prior)
          if (!now.has(key) && removed.length < cap)
            removed.push({
              path: atlasJoin(path, "[" + key + "]"),
              value: atlasBoundValue(item),
            });
        return;
      }
      for (let i = 0; i < Math.max(x.length, y.length) && room(); i++) {
        if (i >= x.length) {
          if (added.length < cap)
            added.push({ path: atlasJoin(path, i), value: atlasBoundValue(y[i]) });
        } else if (i >= y.length) {
          if (removed.length < cap)
            removed.push({ path: atlasJoin(path, i), value: atlasBoundValue(x[i]) });
        } else walk(x[i], y[i], atlasJoin(path, i));
      }
      return;
    }
    if (
      x &&
      y &&
      typeof x === "object" &&
      typeof y === "object" &&
      !Array.isArray(x) &&
      !Array.isArray(y)
    ) {
      const left = x as Record<string, unknown>;
      const right = y as Record<string, unknown>;
      for (const key of Object.keys(right))
        if (key in left) walk(left[key], right[key], atlasJoin(path, key));
        else if (added.length < cap)
          added.push({ path: atlasJoin(path, key), value: atlasBoundValue(right[key]) });
      for (const key of Object.keys(left))
        if (!(key in right) && removed.length < cap)
          removed.push({ path: atlasJoin(path, key), value: atlasBoundValue(left[key]) });
      return;
    }
    if (changed.length < cap)
      changed.push({
        path: path || "(root)",
        from: atlasBoundValue(x),
        to: atlasBoundValue(y),
      });
  }
  if (before === undefined) walk({}, after ?? {}, "");
  else walk(before, after, "");
  return { added, removed, changed };
}

export interface AtlasViewportItem {
  key: string;
  text: string;
}

/**
 * The visible main-content items a page-side scan saw (headings, articles, feed rows in the
 * viewport), bounded and deduped. This is page.diff()'s snapshot material, NOT atlas material:
 * it never enters atlasOf (the 1.5KB budget stays atlas-only), it only rides the diff baseline
 * so scrolling or a live feed actually diffs instead of comparing static header controls.
 */
export function atlasViewportOf(values: unknown): AtlasViewportItem[] {
  const list = Array.isArray(values)
    ? values
    : values && typeof values === "object" && Array.isArray((values as { items?: unknown }).items)
      ? ((values as { items: unknown[] }).items as unknown[])
      : [];
  const out: AtlasViewportItem[] = [];
  const seen = new Set<string>();
  for (const value of list) {
    const entry: Record<string, unknown> =
      value && typeof value === "object" ? (value as Record<string, unknown>) : { text: value };
    const text = atlasSlice(entry.text, 160).replace(/\s+/g, " ").trim();
    if (!text) continue;
    const tag = atlasSlice(entry.tag, 16).toLowerCase();
    const key = atlasSlice(entry.key, 120) || (tag ? tag + ":" : "") + text.slice(0, 80);
    if (!key) continue;
    // Ancestor dedupe: a feed row matches as li, div AND article with the same text, and
    // the scan collects all of them. Identical text is one viewport item, whichever tag
    // won the race — this is what keeps a diff payload ~3x smaller on nested lists.
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ key, text });
    if (out.length >= ATLAS_MAX_VIEWPORT) break;
  }
  return out;
}

export interface AtlasScriptResource {
  frameId: string;
  url: string;
}

/**
 * Script resources from a CDP `Page.getResourceTree` reply (the reply's `frameTree`, or a frame
 * node itself): every already-loaded JS chunk whatever its origin (abs.twimg.com, static
 * .licdn.com, ...), flattened over child frames and deduped by URL, bounded. URL + frame id
 * only — the caller reads bodies with `Page.getResourceContent`, so no CORS read ever happens.
 */
export function atlasScriptResourcesOf(
  tree: unknown,
  max = ATLAS_MAX_TEXTS,
): AtlasScriptResource[] {
  const cap = Math.max(1, Math.min(Number(max) || ATLAS_MAX_TEXTS, 100));
  const root =
    tree && typeof tree === "object" && "frameTree" in (tree as Record<string, unknown>)
      ? (tree as { frameTree?: unknown }).frameTree
      : tree;
  const out: AtlasScriptResource[] = [];
  const seen = new Set<string>();
  // Collect well past the cap, then rank: live pages load 40+ chunks and the GraphQL
  // mappings sit in the api/main/bundle bundles, which walk order alone can cap out.
  const collectCap = Math.min(400, cap * 10);
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object" || out.length >= collectCap) return;
    const frameNode = node as Record<string, unknown>;
    const frame = (frameNode.frame ?? frameNode) as Record<string, unknown>;
    const frameId = String(frame.id ?? frame.frameId ?? "");
    const resources = Array.isArray(frameNode.resources) ? frameNode.resources : [];
    for (const resource of resources) {
      if (out.length >= collectCap) break;
      const entry = resource as Record<string, unknown>;
      const url = atlasSlice(entry.url, 2000);
      if (!url || seen.has(url)) continue;
      const type = atlasSlice(entry.type, 24);
      const byType = type === "Script";
      // Inline regex (not a module const): this function is embedded in the sandbox by source.
      if (!byType && !/\.m?js(\?|#|$)/i.test(url.split(/[?#]/)[0] ?? url)) continue;
      seen.add(url);
      out.push({ frameId, url });
    }
    const children = Array.isArray(frameNode.childFrames) ? frameNode.childFrames : [];
    for (const child of children) walk(child);
  };
  walk(root);
  // Inline rank (sandbox-embedded by source): api/main/bundle chunk basenames first,
  // everything else keeps tree order (Array.sort is stable).
  const rank = (url: string): number => {
    const base = (url.split(/[?#]/)[0] ?? url).split("/").pop() ?? "";
    return /^(api|main|bundle)/i.test(base) ? 0 : 1;
  };
  return out
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry.url) - rank(b.entry.url) || a.index - b.index)
    .slice(0, cap)
    .map(({ entry }) => entry);
}

/* ------------------------------------------------------------------ bundle harvest */

export const ATLAS_OP_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ATLAS_QUERY_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const ATLAS_SHA256 = /^[0-9a-f]{64}$/i;
// Mirrors graphql-queryid.ts (site-mapper): the two fields close together, either order.
export const ATLAS_PAIR_FIRST =
  /queryId["'`]?\s*[:=]\s*["'`]([A-Za-z0-9_-]{8,128})["'`](?:(?![;{}])[\s\S]){0,120}?operationName["'`]?\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]/g;
export const ATLAS_PAIR_SECOND =
  /operationName["'`]?\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`](?:(?![;{}])[\s\S]){0,120}?queryId["'`]?\s*[:=]\s*["'`]([A-Za-z0-9_-]{8,128})["'`]/g;
// The minified-webpack shapes the tempered patterns above miss on live pages (x.com reads
// 40 cross-origin chunks and harvested 0): unquoted keys, either order, with nested
// braces between the fields. The gap may cross braces (the primary patterns' `{`/`}`
// tempering is what missed) but never a `;` statement boundary or ANOTHER
// operationName/queryId field — otherwise one operation steals the next pair's id.
// Scanned after the strict patterns; harvestOneOf still demands one mapping.
export const ATLAS_PAIR_FIRST_MIN =
  /queryId\s*:\s*["']([A-Za-z0-9_-]{10,128})["'](?:(?!(?:operationName|queryId)\s*:|;)[\s\S]){0,120}?operationName\s*:\s*["']([A-Za-z0-9_]+)["']/g;
export const ATLAS_PAIR_SECOND_MIN =
  /operationName\s*:\s*["']([A-Za-z0-9_]+)["'](?:(?!(?:operationName|queryId)\s*:|;)[\s\S]){0,120}?queryId\s*:\s*["']([A-Za-z0-9_-]{10,128})["']/g;
export const ATLAS_PATH_PAIR =
  /\/([A-Za-z0-9_-]{8,128})\/([A-Za-z_][A-Za-z0-9_]*)(?=["'`)\s,;]|$)/g;
// Persisted hashes nest (extensions.persistedQuery), so braces may be crossed; a semicolon is
// the statement boundary a wrong pairing must not cross. One mapping per operation is still
// required before a refresh uses it (harvestOneOf).
export const ATLAS_HASH_FIRST =
  /operationName["'`]?\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`](?:(?![;])[\s\S]){0,220}?sha256Hash["'`]?\s*[:=]\s*["'`]([0-9a-fA-F]{64})["'`]/g;
export const ATLAS_HASH_SECOND =
  /sha256Hash["'`]?\s*[:=]\s*["'`]([0-9a-fA-F]{64})["'`](?:(?![;])[\s\S]){0,220}?operationName["'`]?\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]/g;
export const ATLAS_GRAPHQL_WORD = /graphql/i;

export function atlasValidOp(op: unknown): op is string {
  return typeof op === "string" && ATLAS_OP_NAME.test(op);
}

export function atlasValidId(id: unknown): id is string {
  return typeof id === "string" && ATLAS_QUERY_ID.test(id) && !id.includes("EXPR");
}

/**
 * GraphQL operationName -> queryId / sha256Hash mappings scraped from bundle texts
 * ([source, text] pairs; the source is provenance the caller keeps, mappings carry no text).
 * Pure regex over already-loaded text: nothing is fetched, executed or sent anywhere.
 * Bounded: at most ATLAS_MAX_TEXTS texts, each scanned up to ATLAS_MAX_TEXT_CHARS.
 */
export function harvestGraphqlOf(
  texts: Iterable<readonly [string, string]>,
  max = ATLAS_MAX_HARVEST,
): HarvestedOp[] {
  const cap = Math.max(1, Math.min(Number(max) || ATLAS_MAX_HARVEST, 500));
  const found = new Map<string, HarvestedOp>();
  const add = (op: unknown, queryId?: unknown, hash?: unknown): void => {
    if (!atlasValidOp(op)) return;
    const entry: HarvestedOp = { op };
    if (atlasValidId(queryId)) entry.queryId = queryId;
    if (typeof hash === "string" && ATLAS_SHA256.test(hash)) entry.hash = hash.toLowerCase();
    if (!entry.queryId && !entry.hash) return;
    const key = op + "|" + (entry.queryId ?? "") + "|" + (entry.hash ?? "");
    if (!found.has(key) && found.size < ATLAS_MAX_HARVEST * 4) found.set(key, entry);
  };
  let seen = 0;
  for (const pair of texts) {
    if (seen++ >= ATLAS_MAX_TEXTS || found.size >= cap) break;
    const text = String(pair?.[1] ?? "").slice(0, ATLAS_MAX_TEXT_CHARS);
    if (!text) continue;
    for (const match of text.matchAll(ATLAS_PAIR_FIRST)) add(match[2], match[1]);
    for (const match of text.matchAll(ATLAS_PAIR_SECOND)) add(match[1], match[2]);
    for (const match of text.matchAll(ATLAS_PAIR_FIRST_MIN)) add(match[2], match[1]);
    for (const match of text.matchAll(ATLAS_PAIR_SECOND_MIN)) add(match[1], match[2]);
    for (const match of text.matchAll(ATLAS_HASH_FIRST)) add(match[1], undefined, match[2]);
    for (const match of text.matchAll(ATLAS_HASH_SECOND)) add(match[2], undefined, match[1]);
    for (const match of text.matchAll(ATLAS_PATH_PAIR)) {
      const at = match.index ?? 0;
      const before = text.slice(Math.max(0, at - 80), at);
      if (ATLAS_GRAPHQL_WORD.test(before) || ATLAS_GRAPHQL_WORD.test(match[0] ?? ""))
        add(match[2], match[1]);
    }
  }
  return [...found.values()]
    .sort(
      (a, b) =>
        a.op.localeCompare(b.op) ||
        String(a.queryId ?? a.hash).localeCompare(String(b.queryId ?? b.hash)),
    )
    .slice(0, cap);
}

/** The one mapping for an operation, or undefined when the harvest is missing or ambiguous. */
export function harvestOneOf(
  harvested: readonly HarvestedOp[],
  op: string,
): HarvestedOp | undefined {
  const matches = harvested.filter((entry) => entry.op === op);
  if (matches.length !== 1) return undefined;
  const [only] = matches;
  return only && (only.queryId || only.hash) ? only : undefined;
}

export const ATLAS_ROTATED_TEXT =
  /PersistedQueryNotFound|PERSISTED_QUERY_NOT_FOUND|persisted ?query not found|unknown query ?id|query ?id (?:unknown|not found|invalid)/i;

/**
 * A rotated-hash refusal: HTTP 400/404/410/422, or the persisted-query miss spellings in a
 * GraphQL errors body (often with HTTP 200). Mirrors bundle-heal's healable family; a 401/403
 * or 429 is a wall or auth, never a reason to resend.
 */
export function isRotatedGqlFailure(input: {
  status?: unknown;
  body?: unknown;
  error?: unknown;
}): boolean {
  const status = Number(input?.status);
  if (status === 400 || status === 404 || status === 410 || status === 422) return true;
  const parts = [input?.error, input?.body];
  for (const part of parts) {
    const text =
      typeof part === "string"
        ? part
        : part && typeof part === "object"
          ? JSON.stringify(part).slice(0, 4000)
          : "";
    if (text && ATLAS_ROTATED_TEXT.test(text)) return true;
  }
  return false;
}

export function atlasRefreshJson(node: unknown, mapping: HarvestedOp, depth: number): boolean {
  if (!node || typeof node !== "object" || depth > 6) return false;
  let replaced = false;
  const record = node as Record<string, unknown>;
  const persisted = record.persistedQuery as Record<string, unknown> | undefined;
  if (mapping.hash && persisted && typeof persisted.sha256Hash === "string") {
    if (persisted.sha256Hash.toLowerCase() !== mapping.hash) {
      persisted.sha256Hash = mapping.hash;
      replaced = true;
    }
  }
  if (mapping.queryId && typeof record.queryId === "string") {
    if (record.queryId !== mapping.queryId) {
      record.queryId = mapping.queryId;
      replaced = true;
    }
  }
  for (const value of Object.values(record))
    if (atlasRefreshJson(value, mapping, depth + 1)) replaced = true;
  return replaced;
}

export function atlasRefreshUrl(raw: string, mapping: HarvestedOp): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  let replaced = false;
  const setParam = (name: string, value: string): void => {
    if (parsed.searchParams.get(name) !== value) {
      parsed.searchParams.set(name, value);
      replaced = true;
    }
  };
  if (mapping.queryId && parsed.searchParams.has("queryId")) setParam("queryId", mapping.queryId);
  if (mapping.hash && parsed.searchParams.has("sha256Hash")) setParam("sha256Hash", mapping.hash);
  if (mapping.hash && parsed.searchParams.has("extensions")) {
    try {
      const ext = JSON.parse(parsed.searchParams.get("extensions") ?? "{}") as Record<
        string,
        unknown
      >;
      const persisted = ext.persistedQuery as Record<string, unknown> | undefined;
      if (persisted && typeof persisted.sha256Hash === "string") {
        persisted.sha256Hash = mapping.hash;
        parsed.searchParams.set("extensions", JSON.stringify(ext));
        replaced = true;
      }
    } catch {
      // Not JSON extensions: leave the URL alone.
    }
  }
  const segments = parsed.pathname.split("/");
  if (mapping.queryId) {
    for (let i = 0; i + 1 < segments.length; i++) {
      if (
        segments[i + 1] === mapping.op &&
        atlasValidId(segments[i]) &&
        segments[i] !== mapping.queryId
      ) {
        segments[i] = mapping.queryId;
        replaced = true;
      }
    }
  }
  if (mapping.hash) {
    for (let i = 0; i + 1 < segments.length; i++) {
      if (
        segments[i] === mapping.op &&
        typeof segments[i + 1] === "string" &&
        ATLAS_SHA256.test(segments[i + 1] as string) &&
        (segments[i + 1] as string).toLowerCase() !== mapping.hash
      ) {
        segments[i + 1] = mapping.hash;
        replaced = true;
      }
    }
  }
  if (!replaced) return undefined;
  parsed.pathname = segments.join("/");
  return parsed.href;
}

/**
 * The same call with the fresh mapping swapped in (persisted sha256Hash, queryId field or
 * param, /graphql/<queryId>/<op> and /<op>/<sha256> path segments), or undefined when the
 * call carries none of those or already carries the fresh value. The input is not mutated.
 */
export function gqlRefreshCall(call: GqlCallShape, mapping: HarvestedOp): GqlCallShape | undefined {
  if (!call || typeof call.url !== "string" || !mapping) return undefined;
  let replaced = false;
  let json: unknown = call.json;
  if (json !== undefined) {
    const clone =
      typeof json === "string"
        ? (() => {
            try {
              return JSON.parse(json);
            } catch {
              return undefined;
            }
          })()
        : JSON.parse(JSON.stringify(json));
    if (clone !== undefined && atlasRefreshJson(clone, mapping, 0)) {
      json = clone;
      replaced = true;
    }
  }
  const url = atlasRefreshUrl(call.url, mapping);
  if (url) replaced = true;
  if (!replaced) return undefined;
  return {
    url: url ?? call.url,
    ...(call.method ? { method: call.method } : {}),
    ...(json !== undefined ? { json } : {}),
  };
}
