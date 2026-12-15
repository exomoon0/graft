import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The local SQLite shelf behind `graft sql`: Node 24's built-in node:sqlite (no native
// dependency), one clean table per synced site operation. Queries run read-only; the only
// writes to the file are the projections `graft sql sync` makes.

export const DEFAULT_DB_NAME = "web.sqlite";

/** The default shelf: $XDG_DATA_HOME/graft/web.sqlite, else ~/.local/share/graft/web.sqlite. */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env["XDG_DATA_HOME"]?.trim();
  const base = dataHome ? dataHome : join(homedir(), ".local", "share");
  return join(base, "graft", DEFAULT_DB_NAME);
}

/** A lowercase snake-case slug for a site or operation name ("News.Site" -> "news_site",
 * "listUsersGuilds" -> "list_users_guilds": camelCase splits before lowercasing). */
export function slugify(value: string): string {
  const slug = value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) return "x";
  return /^[a-z]/.test(slug) ? slug : `s_${slug}`;
}

/** The table a synced operation lives in: `<site_slug>_<op_slug>`. */
export function tableNameFor(site: string, operation: string): string {
  return `${slugify(site)}_${slugify(operation)}`;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Opens (creating parent folders) or, when readOnly, opens without creating the file. */
export function openDb(path: string, readOnly = false): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  return new DatabaseSync(path, readOnly ? { readOnly: true } : {});
}

type Row = Record<string, unknown>;

/** Envelope keys whose array value is the rows of an answer, in priority order. */
const ENVELOPE_KEYS = ["data", "items", "results", "records", "rows"];

/**
 * The rows inside a mapped answer: the array itself; else a `{data: [...]}` /
 * `{items: [...]}` (or results/records/rows) envelope's array — chosen by key name, not
 * by size, so a small `data` array beats a larger incidental one; else the largest
 * object array inside it.
 */
export function rowsFromResult(result: unknown): Row[] {
  if (Array.isArray(result)) return result.map(asRow);
  if (result && typeof result === "object") {
    const record = result as Row;
    for (const key of ENVELOPE_KEYS) {
      const value = record[key];
      if (Array.isArray(value)) return value.map(asRow);
    }
    const arrays = Object.values(record).filter((value): value is unknown[] =>
      Array.isArray(value),
    );
    const largest = arrays.sort((a, b) => b.length - a.length)[0];
    if (largest?.length) return largest.map(asRow);
    return [result as Row];
  }
  return [{ value: result ?? null }];
}

function asRow(value: unknown): Row {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Row;
  return { value: value ?? null };
}

/** Every key any row carries, in first-seen order: the table's columns. */
export function columnsOf(rows: Row[]): string[] {
  const columns: string[] = [];
  for (const row of rows)
    for (const key of Object.keys(row)) if (key && !columns.includes(key)) columns.push(key);
  return columns.length ? columns : ["value"];
}

function cellValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function columnType(rows: Row[], column: string): string {
  let numeric = false;
  let integer = true;
  for (const row of rows) {
    const value = row[column];
    if (value === null || value === undefined) continue;
    if (typeof value === "number") {
      numeric = true;
      if (!Number.isInteger(value)) integer = false;
    } else if (typeof value === "boolean") numeric = true;
    else return "TEXT";
  }
  return numeric ? (integer ? "INTEGER" : "REAL") : "TEXT";
}

export interface Projection {
  table: string;
  rows: number;
  columns: string[];
}

/** One synced table's provenance: which mapped operation filled it, and when (`--fresh` needs it). */
export interface SyncMeta {
  site: string;
  operation: string;
  table: string;
  syncedAt: number;
  rows: number;
}

export const SYNC_META_TABLE = "_graft_sync_meta";

function ensureSyncMeta(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(SYNC_META_TABLE)} ` +
      `("site" TEXT, "operation" TEXT, "table" TEXT, "synced_at" INTEGER, "rows" INTEGER, ` +
      `PRIMARY KEY ("site", "operation"))`,
  );
}

/** Records (or refreshes) one table's sync time inside the shelf. */
export function recordSyncMeta(
  db: DatabaseSync,
  site: string,
  operation: string,
  table: string,
  rows: number,
  syncedAt: number,
): void {
  ensureSyncMeta(db);
  db.prepare(
    `INSERT INTO ${quoteIdent(SYNC_META_TABLE)} ("site", "operation", "table", "synced_at", "rows") ` +
      `VALUES (?, ?, ?, ?, ?) ON CONFLICT ("site", "operation") DO UPDATE SET ` +
      `"table" = excluded."table", "synced_at" = excluded."synced_at", "rows" = excluded."rows"`,
  ).run(site, operation, table, syncedAt, rows);
}

/** Every recorded sync in the shelf ([] when the shelf or its meta table does not exist yet). */
export function readSyncMeta(dbPath: string): SyncMeta[] {
  let db: DatabaseSync | undefined;
  try {
    db = openDb(dbPath, true);
    const found = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(SYNC_META_TABLE) as Row | undefined;
    if (!found) return [];
    const rows = db
      .prepare(
        `SELECT "site", "operation", "table", "synced_at", "rows" FROM ${quoteIdent(SYNC_META_TABLE)} ` +
          `ORDER BY "table"`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      site: String(row["site"] ?? ""),
      operation: String(row["operation"] ?? ""),
      table: String(row["table"] ?? ""),
      syncedAt: Number(row["synced_at"] ?? 0),
      rows: Number(row["rows"] ?? 0),
    }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

const FRESH_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * A `--fresh` duration as milliseconds: `30s`, `5m`, `1h`, `2d`, compounds like `1h30m`, or a bare
 * number of seconds. Anything else is a usage error naming the accepted shapes.
 */
export function parseFreshDuration(value: string): number {
  const text = value.trim().toLowerCase();
  const groups = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?/g)];
  const joined = groups.map((group) => group[0].replace(/\s+/g, "")).join("");
  const total = groups.reduce(
    (sum, group) => sum + Number(group[1]) * (FRESH_UNIT_MS[group[2] ?? "s"] ?? 1_000),
    0,
  );
  if (!text || joined !== text.replace(/\s+/g, "") || !(total > 0) || !Number.isFinite(total))
    throw new Error(
      `Usage: graft sql --fresh <duration> (30s, 5m, 1h, 2d or a bare number of seconds); got "${value}"`,
    );
  return Math.round(total);
}

/** Single-quoted literals blanked out, so keyword/semicolon checks never read inside a string. */
export function maskStringLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

/** The tables a query reads (FROM/JOIN targets, quoted or bare), deduped in first-seen order. */
export function tablesInQuery(query: string): string[] {
  const masked = maskStringLiterals(query);
  const tables: string[] = [];
  const pattern =
    /\b(?:from|join)\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$"]*)?))/gi;
  for (const match of masked.matchAll(pattern)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").split(".").at(-1) ?? "";
    const table = raw.replace(/"/g, "").trim();
    if (table && !tables.some((seen) => seen.toLowerCase() === table.toLowerCase()))
      tables.push(table);
  }
  return tables;
}

/** Sync records for `tables` whose age exceeds `freshMs`, in the order the query names them. */
export function staleSyncEntries(
  meta: SyncMeta[],
  tables: string[],
  nowMs: number,
  freshMs: number,
): SyncMeta[] {
  const byTable = new Map(meta.map((entry) => [entry.table.toLowerCase(), entry]));
  const stale: SyncMeta[] = [];
  for (const table of tables) {
    const entry = byTable.get(table.toLowerCase());
    if (entry && nowMs - entry.syncedAt > freshMs) stale.push(entry);
  }
  return stale;
}

/** Replaces one table with a mapped answer's rows, in one transaction, typed by their values. */
export function projectResult(db: DatabaseSync, table: string, result: unknown): Projection {
  const rows = rowsFromResult(result);
  const columns = columnsOf(rows);
  const definitions = columns.map((column) => `${quoteIdent(column)} ${columnType(rows, column)}`);
  db.exec("BEGIN");
  try {
    db.exec(`DROP TABLE IF EXISTS ${quoteIdent(table)}`);
    db.exec(`CREATE TABLE ${quoteIdent(table)} (${definitions.join(", ")})`);
    const insert = db.prepare(
      `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) VALUES (${columns
        .map(() => "?")
        .join(", ")})`,
    );
    for (const row of rows) insert.run(...columns.map((column) => cellValue(row[column])));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { table, rows: rows.length, columns };
}

const WRITE_WORD = /\b(insert|update|delete|replace|drop|alter|create|vacuum|attach|detach)\b/i;

/** The read-only gate for `graft sql "<query>"`: one SELECT/WITH/EXPLAIN statement, nothing else. */
export function assertReadOnlyQuery(query: string): string {
  const sql = query.trim().replace(/;+\s*$/, "");
  if (!sql) throw new Error('graft sql needs a query, e.g. graft sql "SELECT * FROM ... LIMIT 5"');
  // A semicolon or write word inside a string literal is data, not a second statement.
  const masked = maskStringLiterals(sql);
  if (masked.includes(";")) throw new Error("graft sql runs one read-only query at a time");
  if (!/^(select|with|explain)\b/i.test(sql))
    throw new Error("graft sql is read-only: only SELECT, WITH ... SELECT and EXPLAIN queries run");
  if (/^with\b/i.test(masked) && WRITE_WORD.test(masked))
    throw new Error("graft sql is read-only: WITH ... INSERT/UPDATE/DELETE queries do not run");
  return sql;
}

/** Runs one read-only query and returns its rows as plain objects (empty when nothing matched). */
export function queryRows(dbPath: string, query: string): Row[] {
  const sql = assertReadOnlyQuery(query);
  let db: DatabaseSync | undefined;
  try {
    db = openDb(dbPath, true);
    const rows = db.prepare(sql).all() as Row[];
    return rows.map((row) => ({ ...row }));
  } finally {
    db?.close();
  }
}

/** Syncs one mapped answer into its table and returns what landed (rows are counted there). */
export function syncResult(
  dbPath: string,
  site: string,
  operation: string,
  result: unknown,
  nowMs: number = Date.now(),
): Projection {
  const db = openDb(dbPath);
  try {
    const table = tableNameFor(site, operation);
    const projection = projectResult(db, table, result);
    recordSyncMeta(db, site, operation, table, projection.rows, nowMs);
    return projection;
  } finally {
    db.close();
  }
}

/** Renders cell text for the table: NULL is blank, objects are compact JSON. */
function tableCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Rows as an aligned text table: a header, a rule, then one line per row. */
export function formatTable(rows: Row[]): string {
  if (!rows.length) return "no rows\n";
  const columns = columnsOf(rows);
  const widths = columns.map((column) =>
    Math.max(column.length, ...rows.map((row) => tableCell(row[column]).length)),
  );
  const line = (cells: string[]): string =>
    cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join(" | ")
      .trimEnd();
  return (
    [line(columns), line(columns.map((column, index) => "-".repeat(widths[index] ?? 0)))]
      .concat(rows.map((row) => line(columns.map((column) => tableCell(row[column])))))
      .join("\n") + "\n"
  );
}

/** Rows as the stdout shape: a JSON array (for jq, duckdb and pandas) or the text table. */
export function formatRows(rows: Row[], format: "json" | "table"): string {
  return format === "table" ? formatTable(rows) : `${JSON.stringify(rows, null, 2)}\n`;
}
