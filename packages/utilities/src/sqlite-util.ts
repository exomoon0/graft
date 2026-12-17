import type Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type CheckpointMode = "PASSIVE" | "TRUNCATE" | "RESTART";

export interface MaintenanceOptions {
  /** Run `wal_checkpoint` with this mode. Omit to skip. */
  checkpointMode?: CheckpointMode;
  /** Rebuild the database file with `VACUUM`. */
  vacuum?: boolean;
  /** Run `PRAGMA quick_check`. Defaults to true. */
  quickCheck?: boolean;
}

export interface MaintenanceReport {
  integrityOk: boolean;
  integrityDetail: string | null;
  checkpointMode: CheckpointMode | null;
  walBusy: boolean;
  walPages: number;
  walCheckpointed: number;
  pageCount: number;
  pageSize: number;
  freelistCount: number;
  freelistBytes: number;
  vacuumed: boolean;
  freedBytesEstimate: number;
}

/** WAL, NORMAL sync, a 5 s busy timeout, foreign keys on, and in-memory temp tables. */
export function tuneSqlite(db: Database.Database): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  db.pragma("temp_store = MEMORY");
}

/** Tighten a SQLite store on disk: `0700` on the directory, `0600` on files and sidecars. */
export function safeFilePermissions(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:")) return;
  const path = resolve(dbPath);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort on platforms without POSIX modes.
  }
  for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    if (!existsSync(candidate)) continue;
    try {
      chmodSync(candidate, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
  }
}

function readPragma(db: Database.Database, pragma: string): unknown {
  const rows = db.prepare(`PRAGMA ${pragma}`).all() as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return null;
  const values = Object.values(row);
  return values.length === 1 ? (values[0] ?? null) : row;
}

function readNumber(db: Database.Database, pragma: string): number {
  const value = readPragma(db, pragma);
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function quickCheck(db: Database.Database): { ok: boolean; detail: string | null } {
  const rows = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
  const messages = rows
    .flatMap((row) => Object.values(row))
    .map((value) => String(value))
    .filter(Boolean);
  const ok = messages.length === 1 && messages[0]?.toLowerCase() === "ok";
  return { ok, detail: ok ? null : messages.join("; ") };
}

function checkpoint(
  db: Database.Database,
  mode: CheckpointMode,
): { busy: boolean; pages: number; checkpointed: number } {
  const rows = db.prepare(`PRAGMA wal_checkpoint(${mode})`).all() as Array<Record<string, unknown>>;
  const row = rows[0] ?? {};
  return {
    busy: Number(row.busy ?? 0) !== 0,
    pages: Number(row.log ?? 0),
    checkpointed: Number(row.checkpointed ?? 0),
  };
}

/** Checkpoint the WAL, optionally VACUUM, and return a structured health report. */
export function runMaintenance(
  db: Database.Database,
  options: MaintenanceOptions = {},
): MaintenanceReport {
  const integrity = options.quickCheck === false ? { ok: true, detail: null } : quickCheck(db);
  const wal = options.checkpointMode
    ? checkpoint(db, options.checkpointMode)
    : { busy: false, pages: 0, checkpointed: 0 };
  const pageSize = readNumber(db, "page_size");
  const pageCountBefore = readNumber(db, "page_count");
  const freelistBefore = readNumber(db, "freelist_count");
  const freelistBytesBefore = freelistBefore * pageSize;

  let vacuumed = false;
  if (options.vacuum) {
    db.exec("VACUUM");
    vacuumed = true;
  }

  const pageCount = readNumber(db, "page_count");
  const freelistCount = readNumber(db, "freelist_count");
  const freelistBytes = freelistCount * pageSize;

  return {
    integrityOk: integrity.ok,
    integrityDetail: integrity.detail,
    checkpointMode: options.checkpointMode ?? null,
    walBusy: wal.busy,
    walPages: wal.pages,
    walCheckpointed: wal.checkpointed,
    pageCount: vacuumed ? pageCount : pageCountBefore,
    pageSize,
    freelistCount,
    freelistBytes,
    vacuumed,
    freedBytesEstimate: Math.max(0, freelistBytesBefore - freelistBytes),
  };
}
