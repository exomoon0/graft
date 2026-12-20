import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type Database from "better-sqlite3";
import { graftDataDirectory } from "@graft/location";
import { cookieHostMatches, expandCookieDomains } from "./cookie-domain.js";
import {
  resolveChromeProfile,
  type ChromeProfileInfo,
  type CookieDiscoveryOptions,
} from "./cookie-discovery.js";
import { assertManagedProfileDir, ProfileLocks } from "./profile-lifecycle.js";
import { validateProfileName } from "./profile-manager.js";
import { defaultIsAlive } from "./profile-process.js";

// Host-only scoped cookie sync from a local Chrome profile into a Graft-managed profile.
// The source database is never opened in place: the file and its WAL/journal sidecars are
// copied into a private temp snapshot and only that copy is read. Values are copied as opaque
// SQLite bytes/strings (encrypted_value and value intact) and are never returned in reports,
// printed, or logged. The destination write is one transaction under the profile lifecycle lock.

export interface CookieSyncOptions {
  /** Local Chrome-family browser id (default "chrome"). */
  browser?: string | undefined;
  sourceProfile: string;
  domains: readonly string[];
  to: string;
  dataDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  home?: string | undefined;
  /** Test seams. */
  isAlive?: ((pid: number) => boolean) | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface CookieSyncDomainReport {
  domain: string;
  copied: number;
  replaced: number;
}

export interface CookieSyncReport {
  browser: string;
  sourceProfile: string;
  sourceProfileName: string;
  targetProfile: string;
  domains: CookieSyncDomainReport[];
  matched: number;
  copied: number;
  replaced: number;
}

interface SnapshotData {
  columns: string[];
  rows: Record<string, unknown>[];
  schema: string[];
  meta: Array<{ key: string; value: unknown }>;
}

interface ScopedRows {
  entries: Array<{ row: Record<string, unknown>; domainIndex: number }>;
  matchedByDomain: number[];
}

interface WriteCounts {
  replaced: number;
  replacedByDomain: number[];
}

type SqliteDatabase = Database.Database;
interface SqliteConstructor {
  new (filename: string, options?: { readonly?: boolean; fileMustExist?: boolean }): SqliteDatabase;
}
type SqlInputValue = string | number | bigint | Buffer | null;

interface SqliteModule {
  default: SqliteConstructor;
}

let sqliteModule: Promise<SqliteModule> | undefined;

function loadSqlite(): Promise<SqliteModule> {
  sqliteModule ??= import("better-sqlite3").then((mod) => mod as unknown as SqliteModule);
  return sqliteModule;
}

const SIDECAR_SUFFIXES = ["-wal", "-journal"] as const;

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function isInside(child: string, parent: string): boolean {
  const normalChild = process.platform === "win32" ? child.toLowerCase() : child;
  const normalParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  return normalChild === normalParent || normalChild.startsWith(`${normalParent}${sep}`);
}

async function checkedSourceDatabase(profile: ChromeProfileInfo): Promise<string> {
  if (!profile.cookieDb)
    throw new Error(
      `Profile ${profile.directory} (${profile.displayName}) has no Chrome cookie database.`,
    );
  const realRoot = await realpath(profile.profileDir).catch(() => undefined);
  const realDb = await realpath(profile.cookieDb).catch(() => undefined);
  if (!realRoot || !realDb || !isInside(realDb, realRoot))
    throw new Error(
      `Refusing to read profile ${profile.directory}: its cookie database resolves outside the profile folder.`,
    );
  return realDb;
}

async function copySidecar(from: string, to: string): Promise<void> {
  try {
    await copyFile(from, to);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw new Error(
      `Could not snapshot the Chrome cookie database sidecar (${errorCode(error) ?? "copy failed"}).`,
      { cause: error },
    );
  }
}

async function readSnapshotRows(dbPath: string): Promise<SnapshotData> {
  const { default: Sqlite } = await loadSqlite();
  const db = new Sqlite(dbPath);
  try {
    db.exec("PRAGMA query_only = ON");
    db.defaultSafeIntegers(true);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cookies', 'meta')",
      )
      .all() as Array<{ name?: unknown }>;
    if (!tables.some((table) => table.name === "cookies"))
      throw new Error("The Chrome cookie database has no cookies table.");
    const columns = tableColumns(db, "cookies");
    const rows = db.prepare("SELECT * FROM cookies").all() as Record<string, unknown>[];
    const schema = schemaStatements(db);
    const meta = tables.some((table) => table.name === "meta") ? metaRows(db) : [];
    return { columns, rows, schema, meta };
  } finally {
    db.close();
  }
}

function tableColumns(db: SqliteDatabase, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>;
  return rows.map((row) => row.name).filter((name): name is string => typeof name === "string");
}

function schemaStatements(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table', 'index') " +
        "AND tbl_name IN ('cookies', 'meta') " +
        "ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name",
    )
    .all() as Array<{ sql?: unknown }>;
  return rows.map((row) => row.sql).filter((sql): sql is string => typeof sql === "string");
}

function metaRows(db: SqliteDatabase): Array<{ key: string; value: unknown }> {
  const rows = db.prepare("SELECT key, value FROM meta").all() as Array<{
    key?: unknown;
    value?: unknown;
  }>;
  return rows
    .filter((row): row is { key: string; value: unknown } => typeof row.key === "string")
    .map((row) => ({ key: row.key, value: row.value }));
}

async function snapshotSourceCookies(profile: ChromeProfileInfo): Promise<SnapshotData> {
  const realDb = await checkedSourceDatabase(profile);
  const tempDir = await mkdtemp(join(tmpdir(), "graft-cookie-snapshot-"));
  const snapshotDb = join(tempDir, "Cookies");
  try {
    try {
      await copyFile(realDb, snapshotDb);
    } catch (error) {
      throw new Error(
        `Could not snapshot the Chrome cookie database (${errorCode(error) ?? "copy failed"}).`,
        { cause: error },
      );
    }
    for (const suffix of SIDECAR_SUFFIXES)
      await copySidecar(`${realDb}${suffix}`, `${snapshotDb}${suffix}`);
    return await readSnapshotRows(snapshotDb);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function discoveryOptionsOf(options: CookieSyncOptions): CookieDiscoveryOptions {
  return {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.home !== undefined ? { home: options.home } : {}),
  };
}

function scopeSourceCookies(source: SnapshotData, domains: string[]): ScopedRows {
  const matchedByDomain = domains.map(() => 0);
  const entries: ScopedRows["entries"] = [];
  for (const row of source.rows) {
    const host = typeof row.host_key === "string" ? row.host_key : "";
    if (!host) continue;
    const domainIndex = domains.findIndex((domain) => cookieHostMatches(host, domain));
    if (domainIndex < 0) continue;
    if (typeof row.name !== "string" || typeof row.path !== "string") continue;
    entries.push({ row, domainIndex });
    matchedByDomain[domainIndex] = (matchedByDomain[domainIndex] ?? 0) + 1;
  }
  return { entries, matchedByDomain };
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function keyColumns(columns: string[]): string[] {
  return columns.includes("top_frame_site_key")
    ? ["host_key", "name", "path", "top_frame_site_key"]
    : ["host_key", "name", "path"];
}

function keyPredicate(keys: string[]): string {
  return keys
    .map((key) =>
      key === "top_frame_site_key" ? `${quoteIdentifier(key)} IS ?` : `${quoteIdentifier(key)} = ?`,
    )
    .join(" AND ");
}

function normalizeSqlValue(value: unknown): SqlInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint")
    return value;
  if (ArrayBuffer.isView(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new Error("The Chrome cookie database contains an unsupported column value type.");
}

function ensureDestinationSchema(db: SqliteDatabase, source: SnapshotData): Set<string> {
  const hasCookies =
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cookies'").get() !==
    undefined;
  if (!hasCookies) {
    for (const sql of source.schema) db.exec(sql);
    const hasMeta =
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !==
      undefined;
    if (source.meta.length && hasMeta) insertMetaRows(db, source.meta);
  }
  return new Set(tableColumns(db, "cookies"));
}

function insertMetaRows(db: SqliteDatabase, rows: Array<{ key: string; value: unknown }>): void {
  const insert = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
  for (const row of rows) insert.run(row.key, normalizeSqlValue(row.value));
}

function assertCopyColumns(columns: string[]): void {
  for (const required of ["host_key", "name", "path"]) {
    if (!columns.includes(required))
      throw new Error(`The destination cookie database has no ${required} column.`);
  }
}

async function writeScopedCookies(
  dbPath: string,
  source: SnapshotData,
  scoped: ScopedRows,
  domainCount: number,
): Promise<WriteCounts> {
  const { default: Sqlite } = await loadSqlite();
  const db = new Sqlite(dbPath);
  db.defaultSafeIntegers(true);
  const replacedByDomain = new Array<number>(domainCount).fill(0);
  try {
    db.exec("BEGIN IMMEDIATE");
    const destColumns = ensureDestinationSchema(db, source);
    const columns = source.columns.filter((column) => destColumns.has(column));
    assertCopyColumns(columns);
    const keys = keyColumns(columns);
    const where = keyPredicate(keys);
    const existing = db.prepare(`SELECT 1 AS found FROM cookies WHERE ${where} LIMIT 1`);
    const remove = db.prepare(`DELETE FROM cookies WHERE ${where}`);
    const insert = db.prepare(
      `INSERT INTO cookies (${columns.map(quoteIdentifier).join(", ")}) ` +
        `VALUES (${columns.map(() => "?").join(", ")})`,
    );
    let replaced = 0;
    for (const entry of scoped.entries) {
      const keyValues = keys.map((key) => normalizeSqlValue(entry.row[key]));
      if (existing.get(...keyValues)) {
        remove.run(...keyValues);
        replaced += 1;
        replacedByDomain[entry.domainIndex] = (replacedByDomain[entry.domainIndex] ?? 0) + 1;
      }
      const values = columns.map((column) => normalizeSqlValue(entry.row[column]));
      insert.run(...values);
    }
    db.exec("COMMIT");
    return { replaced, replacedByDomain };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction never opened or already ended; the original error is the useful one.
    }
    throw error;
  } finally {
    db.close();
  }
}

interface TargetProfile {
  name: string;
  userDataDir: string;
}

interface ProfilesState {
  profiles: Record<string, { userDataDir?: unknown; managed?: unknown; pid?: unknown }>;
}

async function readProfilesState(dataDir: string): Promise<ProfilesState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dataDir, "profiles.json"), "utf8"));
    if (!parsed || typeof parsed !== "object") return { profiles: {} };
    const profiles = (parsed as { profiles?: unknown }).profiles;
    if (!profiles || typeof profiles !== "object") return { profiles: {} };
    return { profiles: profiles as ProfilesState["profiles"] };
  } catch {
    return { profiles: {} };
  }
}

async function readPidFile(userDataDir: string): Promise<number | undefined> {
  const text = await readFile(join(userDataDir, "graft-chrome.pid"), "utf8").catch(() => undefined);
  const pid = Number(text?.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

async function resolveTargetProfile(
  dataDir: string,
  name: string,
  isAlive: (pid: number) => boolean,
): Promise<TargetProfile> {
  const state = await readProfilesState(dataDir);
  const entry = state.profiles[name];
  if (!entry)
    throw new Error(
      `Profile ${name} is not a managed Graft profile. Create it first: graft browsers create ${name}.`,
    );
  if (entry.managed === false)
    throw new Error(
      `Profile ${name} is not a Graft-managed profile; refusing to write its cookies.`,
    );
  if (typeof entry.userDataDir !== "string")
    throw new Error(`Profile ${name} has no managed folder recorded; refusing to write cookies.`);
  const userDataDir = await assertManagedProfileDir(dataDir, name, entry.userDataDir);
  const pid =
    typeof entry.pid === "number" && Number.isSafeInteger(entry.pid) && entry.pid > 0
      ? entry.pid
      : await readPidFile(userDataDir);
  if (pid !== undefined && isAlive(pid))
    throw new Error(
      `Profile ${name} is running (pid ${pid}). Stop it first: graft browsers stop ${name}.`,
    );
  return { name, userDataDir };
}

async function destinationDatabase(userDataDir: string): Promise<string> {
  const profileDir = join(userDataDir, "Default");
  const networkDir = join(profileDir, "Network");
  const modern = join(networkDir, "Cookies");
  if (await fileExists(modern)) return modern;
  const legacy = join(profileDir, "Cookies");
  if (await fileExists(legacy)) return legacy;
  await mkdir(networkDir, { recursive: true });
  return modern;
}

function buildReport(input: {
  browser: string;
  source: ChromeProfileInfo;
  targetName: string;
  domains: string[];
  scoped: ScopedRows;
  write: WriteCounts;
}): CookieSyncReport {
  const matched = input.scoped.entries.length;
  return {
    browser: input.browser,
    sourceProfile: input.source.directory,
    sourceProfileName: input.source.displayName,
    targetProfile: input.targetName,
    domains: input.domains.map((domain, index) => ({
      domain,
      copied: input.scoped.matchedByDomain[index] ?? 0,
      replaced: input.write.replacedByDomain[index] ?? 0,
    })),
    matched,
    copied: matched,
    replaced: input.write.replaced,
  };
}

/**
 * Copies cookies for the requested domains from a local Chrome profile snapshot into an
 * existing, stopped Graft-managed profile. Returns counts and domains only, never values.
 */
export async function syncChromeCookies(options: CookieSyncOptions): Promise<CookieSyncReport> {
  const domains = expandCookieDomains(options.domains);
  const browser = (options.browser ?? "chrome").trim().toLowerCase();
  const source = await resolveChromeProfile(
    browser,
    options.sourceProfile,
    discoveryOptionsOf(options),
  );
  const snapshot = await snapshotSourceCookies(source);
  const scoped = scopeSourceCookies(snapshot, domains);
  const dataDir = options.dataDir ?? graftDataDirectory();
  const targetName = validateProfileName(options.to);
  const isAlive = options.isAlive ?? defaultIsAlive;
  const locks = new ProfileLocks({
    isAlive,
    sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    now: options.now ?? Date.now,
  });
  return locks.withLock(dataDir, targetName, async () => {
    const target = await resolveTargetProfile(dataDir, targetName, isAlive);
    const dbPath = await destinationDatabase(target.userDataDir);
    const write = await writeScopedCookies(dbPath, snapshot, scoped, domains.length);
    return buildReport({
      browser,
      source,
      targetName,
      domains,
      scoped,
      write,
    });
  });
}
