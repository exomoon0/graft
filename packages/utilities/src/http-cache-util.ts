import Database from "better-sqlite3";
import { chmodSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { sha256 } from "./fs-util.js";
import type { CachedFetchResponse } from "./http-cache.js";

export interface CacheRow {
  cache_key: string;
  url: string;
  method: string;
  vary_key: string;
  vary_names: string | null;
  status: number;
  headers: string;
  body: Buffer | Uint8Array;
  etag: string | null;
  last_modified: string | null;
  created_at: number;
  stale_at: number;
  delete_at: number;
}

export interface ParsedEntry {
  key: string;
  url: string;
  method: string;
  varyKey: string;
  varyNames: string[];
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  etag: string | null;
  lastModified: string | null;
  createdAt: number;
  staleAt: number;
  deleteAt: number;
}

export const CACHEABLE_STATUS = new Set([200, 203, 204, 301, 308]);
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const CACHE_SCHEMA = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS http_cache (
    cache_key TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    method TEXT NOT NULL,
    vary_key TEXT NOT NULL DEFAULT '',
    vary_names TEXT,
    status INTEGER NOT NULL,
    headers TEXT NOT NULL,
    body BLOB NOT NULL,
    etag TEXT,
    last_modified TEXT,
    created_at INTEGER NOT NULL,
    stale_at INTEGER NOT NULL,
    delete_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS http_cache_lookup_idx
    ON http_cache (url, method, delete_at);
  CREATE INDEX IF NOT EXISTS http_cache_expiry_idx
    ON http_cache (delete_at);
  CREATE INDEX IF NOT EXISTS http_cache_created_idx
    ON http_cache (created_at);
`;

export function headerValue(headers: Record<string, string>, name: string): string | null {
  return headers[name.toLowerCase()] ?? null;
}

export function parseCacheControl(headers: Record<string, string>): Record<string, string> {
  const raw = headerValue(headers, "cache-control");
  const directives: Record<string, string> = {};
  if (!raw) return directives;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index < 0) {
      directives[trimmed.toLowerCase()] = "";
      continue;
    }
    const name = trimmed.slice(0, index).trim().toLowerCase();
    const value = trimmed
      .slice(index + 1)
      .trim()
      .replace(/^"|"$/g, "");
    directives[name] = value;
  }
  return directives;
}

function seconds(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function maxAgeMs(headers: Record<string, string>, createdAt: number): number | null {
  const directives = parseCacheControl(headers);
  const shared = seconds(directives["s-maxage"]);
  const local = seconds(directives["max-age"]);
  const chosen = local ?? shared;
  if (chosen !== null) return chosen * 1000;
  const expires = headerValue(headers, "expires");
  if (expires) {
    const expiresAt = Date.parse(expires);
    const dateHeader = headerValue(headers, "date");
    const base = dateHeader ? Date.parse(dateHeader) : createdAt;
    if (Number.isFinite(expiresAt) && Number.isFinite(base)) {
      return Math.max(0, expiresAt - base);
    }
  }
  return null;
}

export function staleWhileRevalidateMs(headers: Record<string, string>): number {
  const directives = parseCacheControl(headers);
  const value = seconds(directives["stale-while-revalidate"]);
  return value === null ? 0 : value * 1000;
}

export function requestHeadersToRecord(init: RequestInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  const headers = init?.headers;
  if (!headers) return record;
  if (headers instanceof Headers) {
    for (const [name, value] of headers.entries()) record[name.toLowerCase()] = value;
  } else if (Array.isArray(headers)) {
    for (const [name, value] of headers) record[String(name).toLowerCase()] = String(value);
  } else {
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) record[name.toLowerCase()] = String(value);
    }
  }
  return record;
}

export function varyKeyFor(names: string[], requestHeaders: Record<string, string>): string {
  if (names.length === 0) return "";
  return JSON.stringify(names.map((name) => [name, requestHeaders[name] ?? null]));
}

export function cacheKeyFor(url: string, method: string, varyKey: string): string {
  return sha256(`${method}\n${url}\n${varyKey}`);
}

export function responseHeaderRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of headers.entries()) record[name.toLowerCase()] = value;
  return record;
}

export function rowToEntry(row: CacheRow): ParsedEntry | null {
  try {
    const varyNames = row.vary_names ? (JSON.parse(row.vary_names) as unknown) : [];
    const headers = JSON.parse(row.headers) as unknown;
    if (!Array.isArray(varyNames) || !headers || typeof headers !== "object") return null;
    const cleanHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === "string") cleanHeaders[key] = value;
    }
    return {
      key: row.cache_key,
      url: row.url,
      method: row.method,
      varyKey: row.vary_key,
      varyNames: varyNames.filter((name): name is string => typeof name === "string"),
      status: row.status,
      headers: cleanHeaders,
      body: Buffer.from(row.body),
      etag: row.etag,
      lastModified: row.last_modified,
      createdAt: row.created_at,
      staleAt: row.stale_at,
      deleteAt: row.delete_at,
    };
  } catch {
    return null;
  }
}

export function buildResponse(
  entry: ParsedEntry,
  flags: {
    fromCache: boolean;
    revalidated: boolean;
    stale: boolean;
    stored: boolean;
    now: number;
    warning?: string;
  },
): CachedFetchResponse {
  const body = entry.body;
  return {
    url: entry.url,
    status: entry.status,
    statusText: "",
    headers: { ...entry.headers },
    body,
    fromCache: flags.fromCache,
    revalidated: flags.revalidated,
    stale: flags.stale,
    stored: flags.stored,
    ...(flags.warning ? { warning: flags.warning } : {}),
    fetchedAt: entry.createdAt,
    ageMs: Math.max(0, flags.now - entry.createdAt),
    text: () => body.toString("utf8"),
    json: <T = unknown>(): T => JSON.parse(body.toString("utf8")) as T,
  };
}

export function isCorruptionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error ? String(error.code ?? "") : "";
  return /not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(
    `${code} ${message}`,
  );
}

export function quarantineDatabase(path: string): string {
  const backup = `${path}.corrupt-${Date.now()}`;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const source = `${path}${suffix}`;
    if (!existsSync(source)) continue;
    try {
      renameSync(source, `${backup}${suffix}`);
    } catch {
      try {
        unlinkSync(source);
      } catch {
        // Best effort; the fresh open below reports a real failure if the file remains.
      }
    }
  }
  return backup;
}

export function tightenPermissions(path: string): void {
  if (path === ":memory:") return;
  try {
    chmodSync(dirname(path), 0o700);
  } catch {
    // Best-effort permission tightening on platforms without POSIX modes.
  }
  if (!existsSync(path)) return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best-effort permission tightening on platforms without POSIX modes.
  }
}

export function openDatabase(path: string): Database.Database {
  const db = new Database(path);
  try {
    db.exec(CACHE_SCHEMA);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Closing a failed handle is best effort.
    }
    throw error;
  }
}
