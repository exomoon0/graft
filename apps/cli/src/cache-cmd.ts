import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";

// `graft cache`: inspect and use the SQLite HTTP response cache (TTL, ETag revalidation,
// bounded eviction, corruption recovery). Purely local; no daemon or Chrome required.

export const CACHE_HELP = `Usage: graft cache stats [--path <file>] [--json]
       graft cache entries [--url <url>] [--limit <n>] [--path <file>] [--json]
       graft cache cleanup [--path <file>] [--json]
       graft cache clear [--path <file>] [--json]
       graft cache fetch <url> [--path <file>] [--method <method>] [--header 'Name: Value']
                           [--ttl-ms <ms>] [--json]

A local SQLite HTTP response cache: fresh max-age replies are served without a request, stale
ETag/Last-Modified entries revalidate with conditional requests, and both entry count and byte
size are bounded. A corrupt database file is quarantined and replaced with a fresh one.

  --path <file>      the SQLite cache file (default: <data dir>/utilities/http-cache.sqlite;
                     GRAFT_HTTP_CACHE_DB overrides the default)
  --url <url>        list entries for one URL only
  --limit <n>        maximum entries to list (default 200)
  --method <method>  request method for fetch (default GET)
  --header 'N: V'    add one request header to fetch
  --ttl-ms <ms>      default freshness when a response has no Cache-Control lifetime
  --json             print machine-readable JSON`;

export interface CacheDeps {
  stdout(text: string): void;
  stderr(text: string): void;
}

function headerPair(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`--header must be "Name: Value", got "${raw}"`);
  return { [raw.slice(0, colon).trim()]: raw.slice(colon + 1).trim() };
}

function numberFlag(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

function printJson(deps: CacheDeps, value: unknown): void {
  deps.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

async function runFetch(
  args: Args,
  deps: CacheDeps,
  path: string | undefined,
  ttlMs: number | undefined,
): Promise<number> {
  const url = args.positional[1];
  if (!url) throw new Error(CACHE_HELP);
  const { HttpCache } = await import("@graft/utilities");
  const headers = headerPair(flag(args, "header"));
  const method = flag(args, "method");
  const cache = new HttpCache({
    ...(path === undefined ? {} : { path }),
    ...(ttlMs === undefined ? {} : { defaultTtlMs: ttlMs }),
  });
  try {
    const response = await cache.fetch(url, {
      ...(method === undefined ? {} : { method }),
      ...(headers === undefined ? {} : { headers }),
    });
    if (has(args, "json")) {
      printJson(deps, {
        url: response.url,
        status: response.status,
        fromCache: response.fromCache,
        revalidated: response.revalidated,
        stale: response.stale,
        stored: response.stored,
        warning: response.warning ?? null,
        etag: response.headers.etag ?? null,
        body: response.text(),
      });
    } else {
      const text = response.text();
      deps.stdout(text.endsWith("\n") ? text : `${text}\n`);
    }
    return 0;
  } finally {
    cache.close();
  }
}

type Cache = import("@graft/utilities").HttpCache;

function inspectStats(cache: Cache, deps: CacheDeps, json: boolean): number {
  const stats = cache.stats();
  if (json) printJson(deps, stats);
  else {
    deps.stdout(
      `entries=${stats.entries} fresh=${stats.fresh} stale=${stats.stale} ` +
        `expired=${stats.expired} bytes=${stats.bytes} maxEntries=${stats.maxEntries} ` +
        `maxBytes=${stats.maxBytes}\n`,
    );
  }
  return 0;
}

function inspectEntries(cache: Cache, args: Args, deps: CacheDeps, json: boolean): number {
  const url = flag(args, "url");
  const limit = numberFlag(args, "limit");
  const entries = cache.entries({
    ...(url === undefined ? {} : { url }),
    ...(limit === undefined ? {} : { limit }),
  });
  if (json) printJson(deps, entries);
  else {
    for (const entry of entries)
      deps.stdout(
        `${entry.method} ${entry.url} status=${entry.status} bytes=${entry.bytes} ` +
          `stale=${entry.stale} expired=${entry.expired} etag=${entry.etag ?? ""}\n`,
      );
  }
  return 0;
}

function inspectCleanup(cache: Cache, deps: CacheDeps, json: boolean): number {
  const result = cache.cleanup();
  if (json) printJson(deps, result);
  else {
    deps.stdout(
      `removedExpired=${result.removedExpired} removedOverflow=${result.removedOverflow}\n`,
    );
  }
  return 0;
}

function inspectClear(cache: Cache, deps: CacheDeps, json: boolean): number {
  const removed = cache.clear();
  if (json) printJson(deps, { removed });
  else deps.stdout(`removed=${removed}\n`);
  return 0;
}

async function runInspect(
  action: string,
  args: Args,
  deps: CacheDeps,
  path: string | undefined,
): Promise<number> {
  const { HttpCache } = await import("@graft/utilities");
  const cache = new HttpCache({ ...(path === undefined ? {} : { path }) });
  const json = has(args, "json");
  try {
    if (action === "stats") return inspectStats(cache, deps, json);
    if (action === "entries") return inspectEntries(cache, args, deps, json);
    if (action === "cleanup") return inspectCleanup(cache, deps, json);
    if (action === "clear") return inspectClear(cache, deps, json);
    throw new Error(CACHE_HELP);
  } finally {
    cache.close();
  }
}

/** Runs one `graft cache` action. */
export async function runCache(
  args: Args,
  deps: CacheDeps = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const action = args.positional[0] ?? "";
  const path = flag(args, "path");
  const ttlMs = numberFlag(args, "ttl-ms");
  if (action === "fetch") return runFetch(args, deps, path, ttlMs);
  return runInspect(action, args, deps, path);
}

export function cacheCommand(): Command {
  return {
    name: "cache",
    group: "Utilities",
    summary: "local SQLite HTTP response cache: stats, entries, cleanup, fetch",
    help: CACHE_HELP,
    run: (args) => runCache(args),
  };
}
