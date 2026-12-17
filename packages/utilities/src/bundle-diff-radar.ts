import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWriteJson, ensurePrivateDir, readJsonIfExists, sha256 } from "./fs-util.js";

export interface AssetManifest {
  scripts: string[];
  styles: string[];
  preloads: string[];
  other: string[];
}

export interface BundleSnapshot {
  version: 1;
  url: string;
  day: string;
  capturedAt: string;
  htmlHash: string;
  assets: AssetManifest;
  assetHashes: Record<string, string>;
  apiRoutes: string[];
  graphqlOperations: string[];
  flags: string[];
}

export interface BundleDiff {
  url: string;
  from: string | null;
  to: string;
  addedAssets: string[];
  removedAssets: string[];
  changedAssets: string[];
  addedApiRoutes: string[];
  removedApiRoutes: string[];
  addedGraphqlOperations: string[];
  removedGraphqlOperations: string[];
  addedFlags: string[];
  removedFlags: string[];
  htmlChanged: boolean;
}

export interface CaptureOptions {
  url: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxAssets?: number;
  maxAssetBytes?: number;
  assetFilter?: (url: string) => boolean;
}

export interface RadarOptions {
  root: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxAssets?: number;
  maxAssetBytes?: number;
  headers?: Record<string, string>;
}

const API_PREFIXES = [
  "/api",
  "/v1",
  "/v2",
  "/v3",
  "/v4",
  "/v5",
  "/v6",
  "/v7",
  "/v8",
  "/v9",
  "/graphql",
  "/gql",
  "/rest",
  "/internal",
  "/wp-json",
];

const STATIC_EXTENSION =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|zip)$/i;

function absolute(value: string, baseUrl: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  if (trimmed.startsWith("javascript:")) return null;
  try {
    const url = new URL(trimmed, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function attributeValue(attributes: string, name: string): string | null {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = pattern.exec(attributes);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function scriptUrls(html: string, baseUrl: string): string[] {
  const scripts: string[] = [];
  const scriptPattern = /<script\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptPattern.exec(html)) !== null) {
    const source = attributeValue(match[1] ?? "", "src");
    if (!source) continue;
    const url = absolute(source, baseUrl);
    if (url) scripts.push(url);
  }
  return scripts;
}

function linkUrls(html: string, baseUrl: string): Omit<AssetManifest, "scripts"> {
  const styles: string[] = [];
  const preloads: string[] = [];
  const other: string[] = [];
  const linkPattern = /<link\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(html)) !== null) {
    const attributes = match[1] ?? "";
    const href = attributeValue(attributes, "href");
    if (!href) continue;
    const url = absolute(href, baseUrl);
    if (!url) continue;
    const rel = (attributeValue(attributes, "rel") ?? "").toLowerCase();
    if (rel.includes("stylesheet")) styles.push(url);
    else if (rel.includes("modulepreload") || rel.includes("preload")) preloads.push(url);
    else other.push(url);
  }
  return { styles, preloads, other };
}

function importUrls(html: string, baseUrl: string): string[] {
  const preloads: string[] = [];
  const importPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = importPattern.exec(html)) !== null) {
    const url = absolute(match[1] ?? "", baseUrl);
    if (url && /\.(?:js|mjs|css)$/i.test(url)) preloads.push(url);
  }
  return preloads;
}

/** Extract script, stylesheet, and preload URLs from a page's HTML. */
export function extractAssetManifest(html: string, baseUrl: string): AssetManifest {
  const links = linkUrls(html, baseUrl);
  return {
    scripts: uniqueSorted(scriptUrls(html, baseUrl)),
    styles: uniqueSorted(links.styles),
    preloads: uniqueSorted([...links.preloads, ...importUrls(html, baseUrl)]),
    other: uniqueSorted(links.other),
  };
}

function normalizeApiRoute(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 300) return null;
  let path = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      path = url.pathname;
    } catch {
      return null;
    }
  }
  path = path.split("?")[0]?.split("#")[0] ?? "";
  if (!path.startsWith("/")) return null;
  if (STATIC_EXTENSION.test(path)) return null;
  if (!API_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return null;
  }
  return path.replace(/\/{2,}/g, "/");
}

/** Extract quoted API route strings from frontend JavaScript or HTML. */
export function extractApiRoutes(text: string): string[] {
  const routes: string[] = [];
  const quoted = /["'`]((?:\/|https?:\/\/)[^"'`\\\s]{2,300})["'`]/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(text)) !== null) {
    const route = normalizeApiRoute(match[1] ?? "");
    if (route) routes.push(route);
  }
  return uniqueSorted(routes);
}

/** Extract GraphQL operation names from source text. */
export function extractGraphqlOperations(text: string): string[] {
  const names: string[] = [];
  const definition = /\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let match: RegExpExecArray | null;
  while ((match = definition.exec(text)) !== null) names.push(match[1] as string);
  const operationName = /\boperationName\s*[:=]\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g;
  while ((match = operationName.exec(text)) !== null) names.push(match[1] as string);
  return uniqueSorted(names);
}

const FLAG_NOISE = new Set([
  "name",
  "key",
  "value",
  "enabled",
  "disabled",
  "true",
  "false",
  "null",
  "undefined",
  "feature",
  "flag",
  "experiment",
]);

/** Extract feature-flag-like tokens from frontend source text. */
export function extractFlags(text: string): string[] {
  const flags: string[] = [];
  const named =
    /\b(?:feature|flag|experiment|toggle)(?:[_-]?(?:name|key|flag))?["'\s:=]+["']?([A-Za-z0-9_.-]{3,64})/gi;
  let match: RegExpExecArray | null;
  while ((match = named.exec(text)) !== null) {
    const value = match[1] as string;
    if (!FLAG_NOISE.has(value.toLowerCase())) flags.push(value);
  }
  const constant = /__FEATURE_([A-Z0-9_]{2,64})__/g;
  while ((match = constant.exec(text)) !== null) flags.push((match[1] as string).toLowerCase());
  const attribute = /\bdata-feature(?:-flag)?\s*=\s*["']([A-Za-z0-9_.-]{3,64})["']/gi;
  while ((match = attribute.exec(text)) !== null) flags.push(match[1] as string);
  return uniqueSorted(flags);
}

function inlineScripts(html: string): string {
  const parts: string[] = [];
  const pattern = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) parts.push(match[1] ?? "");
  return parts.join("\n");
}

function fetchableAssets(manifest: AssetManifest, pageUrl: string): string[] {
  const pageHost = new URL(pageUrl).host;
  const candidates = [...manifest.scripts, ...manifest.preloads, ...manifest.styles];
  return uniqueSorted(candidates).filter((asset) => {
    try {
      return new URL(asset).host === pageHost;
    } catch {
      return false;
    }
  });
}

async function fetchAssetHash(
  fetchImpl: typeof fetch,
  asset: string,
  maxAssetBytes: number,
): Promise<{ hash: string; text: string }> {
  try {
    const response = await fetchImpl(asset, {
      headers: { accept: "application/javascript,text/css,*/*" },
      redirect: "follow",
    });
    if (!response.ok) return { hash: "", text: "" };
    const text = (await response.text()).slice(0, maxAssetBytes);
    return { hash: sha256(text), text };
  } catch {
    return { hash: "", text: "" };
  }
}

/**
 * Capture a public frontend snapshot: asset manifest, API route strings,
 * GraphQL operation names, and flag-like tokens. Only explicit `fetch` calls
 * are made; nothing is executed.
 */
export async function captureBundleSnapshot(options: CaptureOptions): Promise<BundleSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now?.() ?? Date.now();
  const response = await fetchImpl(options.url, {
    headers: {
      accept: "text/html,application/xhtml+xml",
      ...(options.headers ?? {}),
    },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Bundle snapshot for ${options.url} returned HTTP ${response.status}`);
  }
  const finalUrl = response.url || options.url;
  const html = await response.text();
  const assets = extractAssetManifest(html, finalUrl);
  const maxAssets = options.maxAssets ?? 40;
  const maxAssetBytes = options.maxAssetBytes ?? 2 * 1024 * 1024;
  const allowed = options.assetFilter
    ? fetchableAssets(assets, finalUrl).filter((asset) => options.assetFilter?.(asset) === true)
    : fetchableAssets(assets, finalUrl);

  const assetHashes: Record<string, string> = {};
  const sourceParts: string[] = [];
  for (const asset of allowed.slice(0, maxAssets)) {
    const fetched = await fetchAssetHash(fetchImpl, asset, maxAssetBytes);
    assetHashes[asset] = fetched.hash;
    if (fetched.text !== "") sourceParts.push(fetched.text);
  }
  const source = `${inlineScripts(html)}\n${sourceParts.join("\n")}`;
  return {
    version: 1,
    url: finalUrl,
    day: new Date(now).toISOString().slice(0, 10),
    capturedAt: new Date(now).toISOString(),
    htmlHash: sha256(html),
    assets,
    assetHashes,
    apiRoutes: extractApiRoutes(source),
    graphqlOperations: extractGraphqlOperations(source),
    flags: extractFlags(`${html}\n${source}`),
  };
}

function difference(before: string[], after: string[]): string[] {
  const old = new Set(before);
  return after.filter((value) => !old.has(value));
}

function allAssets(snapshot: BundleSnapshot | null): string[] {
  if (!snapshot) return [];
  return uniqueSorted([
    ...snapshot.assets.scripts,
    ...snapshot.assets.styles,
    ...snapshot.assets.preloads,
    ...snapshot.assets.other,
  ]);
}

function changedAssetHashes(
  before: BundleSnapshot | null,
  after: BundleSnapshot,
  afterAssets: string[],
): string[] {
  if (!before) return [];
  return afterAssets.filter((asset) => {
    const oldHash = before.assetHashes[asset];
    const newHash = after.assetHashes[asset];
    return oldHash !== undefined && newHash !== undefined && oldHash !== newHash;
  });
}

export function diffBundleSnapshots(
  before: BundleSnapshot | null,
  after: BundleSnapshot,
): BundleDiff {
  const beforeAssets = allAssets(before);
  const afterAssets = allAssets(after);
  const beforeRoutes = before?.apiRoutes ?? [];
  const beforeOps = before?.graphqlOperations ?? [];
  const beforeFlags = before?.flags ?? [];
  return {
    url: after.url,
    from: before?.day ?? null,
    to: after.day,
    addedAssets: difference(beforeAssets, afterAssets),
    removedAssets: difference(afterAssets, beforeAssets),
    changedAssets: changedAssetHashes(before, after, afterAssets),
    addedApiRoutes: difference(beforeRoutes, after.apiRoutes),
    removedApiRoutes: difference(after.apiRoutes, beforeRoutes),
    addedGraphqlOperations: difference(beforeOps, after.graphqlOperations),
    removedGraphqlOperations: difference(after.graphqlOperations, beforeOps),
    addedFlags: difference(beforeFlags, after.flags),
    removedFlags: difference(after.flags, beforeFlags),
    htmlChanged: before !== null && before.htmlHash !== after.htmlHash,
  };
}

export interface CaptureResult {
  snapshot: BundleSnapshot;
  path: string;
  baselineDay: string | null;
  diff: BundleDiff;
}

function hostDirectory(root: string, url: string): string {
  const host = new URL(url).hostname.replace(/[^a-z0-9.-]+/gi, "_");
  return resolve(root, "snapshots", host);
}

function listSnapshotFiles(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/**
 * Local day-over-day radar. Snapshots are plain JSON files under
 * `<root>/snapshots/<host>/<YYYY-MM-DD>.json`.
 */
export class BundleDiffRadar {
  readonly root: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly clock: () => number;
  private readonly maxAssets: number | undefined;
  private readonly maxAssetBytes: number | undefined;
  private readonly headers: Record<string, string> | undefined;

  constructor(options: RadarOptions) {
    this.root = resolve(options.root);
    this.fetchImpl = options.fetchImpl;
    this.clock = options.now ?? (() => Date.now());
    this.maxAssets = options.maxAssets;
    this.maxAssetBytes = options.maxAssetBytes;
    this.headers = options.headers;
  }

  directoryFor(url: string): string {
    return hostDirectory(this.root, url);
  }

  history(url: string): BundleSnapshot[] {
    const directory = this.directoryFor(url);
    const files = listSnapshotFiles(directory);
    const snapshots: BundleSnapshot[] = [];
    for (const file of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
      const snapshot = readJsonIfExists<BundleSnapshot>(resolve(directory, file));
      if (snapshot?.version === 1) snapshots.push(snapshot);
    }
    return snapshots.sort((left, right) => left.day.localeCompare(right.day));
  }

  private baseline(url: string, today: string): BundleSnapshot | null {
    const history = this.history(url);
    const previousDay = [...history].reverse().find((snapshot) => snapshot.day < today);
    if (previousDay) return previousDay;
    return history.find((snapshot) => snapshot.day === today) ?? null;
  }

  async capture(options: {
    url: string;
    headers?: Record<string, string>;
  }): Promise<CaptureResult> {
    const now = this.clock();
    const headers = options.headers ?? this.headers;
    const snapshot = await captureBundleSnapshot({
      url: options.url,
      ...(headers === undefined ? {} : { headers }),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      now: () => now,
      ...(this.maxAssets === undefined ? {} : { maxAssets: this.maxAssets }),
      ...(this.maxAssetBytes === undefined ? {} : { maxAssetBytes: this.maxAssetBytes }),
    });
    const today = new Date(now).toISOString().slice(0, 10);
    const baseline = this.baseline(options.url, today);
    const diff = diffBundleSnapshots(baseline, snapshot);
    const directory = this.directoryFor(options.url);
    ensurePrivateDir(directory);
    const path = resolve(directory, `${today}.json`);
    atomicWriteJson(path, snapshot);
    return { snapshot, path, baselineDay: baseline?.day ?? null, diff };
  }
}
