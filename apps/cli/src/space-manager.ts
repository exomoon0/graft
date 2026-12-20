/* eslint-disable complexity -- lease acquire/renew/takeover branches are the explicit state machine */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import type Database from "better-sqlite3";
import { ProfileManager, type LaunchOptions, type ProfileEntry } from "./profile-manager.js";
import { ProfileUsageError } from "./profile-proxy.js";
import { defaultIsAlive } from "./profile-process.js";
import {
  DEFAULT_LEASE_TTL_MS,
  SHARED_SPACE,
  SpaceLeaseError,
  SpaceLockedError,
  SpaceUsageError,
  checkedLocale,
  checkedProxy,
  checkedTimezone,
  lockSummary,
  rowToLease,
  rowToRecord,
  spaceProfileName,
  validateSpaceName,
  type CreateSpaceOptions,
  type LockRow,
  type RemoveSpaceResult,
  type SpaceInfo,
  type SpaceLease,
  type SpaceLockSummary,
  type SpaceKind,
  type SpaceManagerDeps,
  type SpaceProfileManager,
  type SpaceRow,
  type StopSpaceResult,
  type UseSpaceOptions,
  type UseSpaceResult,
} from "./space-types.js";

export * from "./space-types.js";

type SqliteDatabase = Database.Database;
interface SqliteConstructor {
  new (filename: string, options?: { readonly?: boolean; fileMustExist?: boolean }): SqliteDatabase;
}
interface SqliteModule {
  default: SqliteConstructor;
}

let sqliteModule: Promise<SqliteModule> | undefined;
function loadSqlite(): Promise<SqliteModule> {
  sqliteModule ??= import("better-sqlite3").then((mod) => mod as unknown as SqliteModule);
  return sqliteModule;
}

// Graft Spaces: named working lanes over the existing Chrome profile building block.
//
// The default Shared Space has no Chrome profile of its own. It uses the existing signed-in
// Chrome profile and the session/tab-group lane, and hands ownership to one worker at a time
// through an exclusive SQLite row lock with a TTL and heartbeat. An isolated Space (created
// automatically with --proxy or --isolated) binds a dedicated managed Chrome profile underneath
// through ProfileManager, with its own cookies, storage, proxy routing, timezone and locale.
//
// Releasing a lease, letting it expire, or taking over after the owner process crashed are all
// clean: one transaction removes only stale lock data, and the space/profile rows are untouched.

export class SpaceManager {
  private db: SqliteDatabase | undefined;
  private readonly deps: SpaceManagerDeps;
  private readonly now: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly profiles: SpaceProfileManager;

  constructor(deps: SpaceManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.isAlive = deps.isAlive ?? defaultIsAlive;
    this.profiles =
      deps.profiles ??
      (new ProfileManager({ dataDir: deps.dataDir }) as unknown as SpaceProfileManager);
  }

  get dataDir(): string {
    return this.deps.dataDir;
  }

  private databasePath(): string {
    return this.deps.dbPath ?? join(this.deps.dataDir, "spaces.sqlite");
  }

  private async open(): Promise<SqliteDatabase> {
    if (this.db) return this.db;
    const { default: Sqlite } = await loadSqlite();
    await mkdir(dirname(this.databasePath()), { recursive: true, mode: 0o700 });
    const db = new Sqlite(this.databasePath());
    db.pragma("busy_timeout = 5000");
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS spaces (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('shared', 'isolated')),
        profile TEXT,
        proxy_server TEXT,
        proxy_pac_url TEXT,
        timezone TEXT,
        locale TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        last_used_by TEXT,
        last_session TEXT,
        stopped_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS space_locks (
        space TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        session TEXT NOT NULL,
        token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    const now = this.now();
    db.prepare(
      "INSERT OR IGNORE INTO spaces(name, kind, created_at, updated_at) VALUES (?, 'shared', ?, ?)",
    ).run(SHARED_SPACE, now, now);
    this.db = db;
    return db;
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private transaction<T>(db: SqliteDatabase, run: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction never opened or already ended; keep the original error.
      }
      throw error;
    }
  }

  private spaceRow(db: SqliteDatabase, name: string): SpaceRow | undefined {
    return db.prepare("SELECT * FROM spaces WHERE name = ?").get(name) as SpaceRow | undefined;
  }

  private lockRow(db: SqliteDatabase, space: string): LockRow | undefined {
    return db.prepare("SELECT * FROM space_locks WHERE space = ?").get(space) as
      LockRow | undefined;
  }

  private lockIsLive(row: LockRow, now: number): boolean {
    if (row.expires_at <= now) return false;
    if (row.owner_pid > 0 && !this.isAlive(row.owner_pid)) return false;
    return true;
  }

  /** Removes an expired lease or one whose owner process is gone; returns true when it did. */
  private pruneLock(db: SqliteDatabase, space: string, now: number): boolean {
    const row = this.lockRow(db, space);
    if (!row) return false;
    if (this.lockIsLive(row, now)) return false;
    db.prepare("DELETE FROM space_locks WHERE space = ?").run(space);
    return true;
  }

  private requireSpace(db: SqliteDatabase, name: string): SpaceRow {
    const row = this.spaceRow(db, name);
    if (!row)
      throw new Error(
        `No Space named ${name}. Create it first: graft space create ${name}` +
          (name === SHARED_SPACE ? "" : ` (or use the default Shared Space: graft space use)`),
      );
    return row;
  }

  async create(name: string, options: CreateSpaceOptions = {}): Promise<SpaceInfo> {
    const checked = validateSpaceName(name);
    const proxy = checkedProxy(options);
    const timezone = checkedTimezone(options.timezone);
    const locale = checkedLocale(options.locale);
    const wantsIsolated =
      options.isolated === true ||
      proxy.proxyServer !== undefined ||
      proxy.proxyPacUrl !== undefined;
    const db = await this.open();
    const now = this.now();
    const existing = this.spaceRow(db, checked);
    if (existing) {
      if (wantsIsolated && existing.kind !== "isolated")
        throw new SpaceUsageError(
          `Space "${checked}" is Shared and uses your existing Chrome profile; create a named isolated Space instead (graft space create work --isolated).`,
        );
      if (existing.kind === "isolated" && wantsIsolated) {
        const updated = this.transaction(db, () => {
          const next = {
            ...existing,
            proxy_server: proxy.proxyServer ?? existing.proxy_server,
            proxy_pac_url: proxy.proxyPacUrl ?? existing.proxy_pac_url,
            timezone: timezone ?? existing.timezone,
            locale: locale ?? existing.locale,
            updated_at: now,
          };
          db.prepare(
            "UPDATE spaces SET proxy_server = ?, proxy_pac_url = ?, timezone = ?, locale = ?, updated_at = ? WHERE name = ?",
          ).run(
            next.proxy_server,
            next.proxy_pac_url,
            next.timezone,
            next.locale,
            next.updated_at,
            checked,
          );
          return next;
        });
        return this.infoFromRows(db, updated);
      }
      return this.infoFromRows(db, existing);
    }
    const kind: SpaceKind = wantsIsolated ? "isolated" : "shared";
    const profile = kind === "isolated" ? spaceProfileName(checked) : undefined;
    if (profile) await this.profiles.create(profile);
    const row: SpaceRow = {
      name: checked,
      kind,
      profile: profile ?? null,
      proxy_server: proxy.proxyServer ?? null,
      proxy_pac_url: proxy.proxyPacUrl ?? null,
      timezone: timezone ?? null,
      locale: locale ?? null,
      created_at: now,
      updated_at: now,
      last_used_at: null,
      last_used_by: null,
      last_session: null,
      stopped_at: null,
    };
    const saved = this.transaction(db, () => {
      const current = this.spaceRow(db, checked);
      if (current) return current;
      db.prepare(
        `INSERT INTO spaces(name, kind, profile, proxy_server, proxy_pac_url, timezone, locale,
           created_at, updated_at, last_used_at, last_used_by, last_session, stopped_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      ).run(
        row.name,
        row.kind,
        row.profile,
        row.proxy_server,
        row.proxy_pac_url,
        row.timezone,
        row.locale,
        row.created_at,
        row.updated_at,
      );
      return row;
    });
    return this.infoFromRows(db, saved);
  }

  private lockSummaryFor(
    db: SqliteDatabase,
    row: SpaceRow,
    now: number,
  ): {
    locked: boolean;
    lock?: SpaceLockSummary;
  } {
    const lock = this.lockRow(db, row.name);
    if (!lock) return { locked: false };
    if (!this.lockIsLive(lock, now)) {
      this.transaction(db, () => {
        this.pruneLock(db, row.name, now);
      });
      return { locked: false };
    }
    return { locked: true, lock: lockSummary(lock) };
  }

  private async infoFromRows(db: SqliteDatabase, row: SpaceRow): Promise<SpaceInfo> {
    const record = rowToRecord(row);
    const now = this.now();
    const lock = this.lockSummaryFor(db, row, now);
    const profileState = await this.profileStateFor(row.profile);
    return {
      ...record,
      ...lock,
      ...(profileState ? { profileStatus: profileState.status } : {}),
      ...(profileState?.readiness ? { profileReadiness: profileState.readiness } : {}),
    };
  }

  private async profileStateFor(
    profile: string | null,
  ): Promise<{ status: "running" | "stopped"; readiness?: string } | undefined> {
    if (!profile || !this.profiles.list) return undefined;
    try {
      const list = await this.profiles.list();
      const found = list.find((entry) => entry.name === profile);
      if (!found) return undefined;
      return {
        status: found.status === "running" ? "running" : "stopped",
        ...(found.readiness ? { readiness: found.readiness } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async list(): Promise<SpaceInfo[]> {
    const db = await this.open();
    const rows = db
      .prepare("SELECT * FROM spaces ORDER BY CASE name WHEN 'shared' THEN 0 ELSE 1 END, name")
      .all() as SpaceRow[];
    const now = this.now();
    const infos: SpaceInfo[] = [];
    for (const row of rows) infos.push(await this.infoFromRows(db, row));
    // Pruning happens above through lockSummaryFor; keep `now` referenced for clarity.
    void now;
    return infos;
  }

  async get(name: string): Promise<SpaceInfo | undefined> {
    const checked = validateSpaceName(name);
    const db = await this.open();
    const row = this.spaceRow(db, checked);
    return row ? this.infoFromRows(db, row) : undefined;
  }

  private async acquireLock(
    db: SqliteDatabase,
    checked: string,
    options: UseSpaceOptions,
  ): Promise<{ lease: SpaceLease; renewed: boolean; takeover: boolean }> {
    const now = this.now();
    const ownerPid = options.ownerPid ?? this.deps.ownerPid ?? process.pid;
    const owner = options.owner?.trim() || `pid:${ownerPid}`;
    const session = options.session?.trim() || `space-${checked}`;
    const ttlMs = options.ttlMs ?? this.deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      throw new SpaceUsageError("--ttl must be a positive number of seconds.");
    return this.transaction(db, () => {
      this.requireSpace(db, checked);
      const existing = this.lockRow(db, checked);
      let renewed = false;
      let takeover = false;
      if (existing) {
        const live = this.lockIsLive(existing, now);
        if (live && existing.owner !== owner)
          throw new SpaceLockedError({
            space: checked,
            holder: existing.owner,
            holderPid: existing.owner_pid,
            session: existing.session,
            expiresAt: existing.expires_at,
          });
        if (live && existing.owner === owner) {
          renewed = true;
          const expiresAt = Math.max(existing.expires_at, now + ttlMs);
          db.prepare(
            "UPDATE space_locks SET session = ?, heartbeat_at = ?, expires_at = ? WHERE space = ?",
          ).run(session, now, expiresAt, checked);
          const row = this.lockRow(db, checked) as LockRow;
          this.touchUsed(db, checked, owner, session, now);
          return { lease: rowToLease(row), renewed, takeover };
        }
        takeover = Boolean(existing.owner !== owner);
        db.prepare("DELETE FROM space_locks WHERE space = ?").run(checked);
      }
      const lease: SpaceLease = {
        space: checked,
        owner,
        ownerPid,
        session,
        token: randomUUID(),
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt: now + ttlMs,
      };
      db.prepare(
        `INSERT INTO space_locks(space, owner, owner_pid, session, token, acquired_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        lease.space,
        lease.owner,
        lease.ownerPid,
        lease.session,
        lease.token,
        lease.acquiredAt,
        lease.heartbeatAt,
        lease.expiresAt,
      );
      this.touchUsed(db, checked, owner, session, now);
      return { lease, renewed, takeover };
    });
  }

  private touchUsed(
    db: SqliteDatabase,
    name: string,
    owner: string,
    session: string,
    now: number,
  ): void {
    db.prepare(
      "UPDATE spaces SET last_used_at = ?, last_used_by = ?, last_session = ?, stopped_at = NULL, updated_at = ? WHERE name = ?",
    ).run(now, owner, session, now, name);
  }

  async use(name: string = SHARED_SPACE, options: UseSpaceOptions = {}): Promise<UseSpaceResult> {
    const checked = validateSpaceName(name);
    const db = await this.open();
    const acquired = await this.acquireLock(db, checked, options);
    const row = this.spaceRow(db, checked) as SpaceRow;
    const kind = row.kind === "isolated" ? "isolated" : "shared";
    const profile = row.profile;
    let profileEntry: unknown;
    if (kind === "isolated" && profile) {
      if (!this.profiles.ensureRunning)
        throw new SpaceUsageError("This context cannot launch the Space's managed profile.");
      try {
        const launchOptions: LaunchOptions = {
          ...(row.proxy_server ? { proxyServer: row.proxy_server } : {}),
          ...(row.proxy_pac_url ? { proxyPacUrl: row.proxy_pac_url } : {}),
          ...(row.timezone ? { timezone: row.timezone } : {}),
          ...(row.locale ? { locale: row.locale } : {}),
        };
        profileEntry = (await this.profiles.ensureRunning(profile, launchOptions)) as
          ProfileEntry | undefined;
      } catch (error) {
        // The launch failed: release only this acquisition so nothing is left held.
        this.releaseByToken(db, checked, acquired.lease.token);
        throw error;
      }
    }
    const space = await this.infoFromRows(db, row);
    return {
      space,
      lease: acquired.lease,
      session: acquired.lease.session,
      browser: kind === "isolated" ? (profile ?? null) : null,
      profile: profile ?? null,
      ...(profileEntry !== undefined ? { profileEntry } : {}),
      renewed: acquired.renewed,
      takeover: acquired.takeover,
    };
  }

  private releaseByToken(db: SqliteDatabase, space: string, token: string): boolean {
    return this.transaction(db, () => {
      const row = this.lockRow(db, space);
      if (!row || row.token !== token) return false;
      db.prepare("DELETE FROM space_locks WHERE space = ?").run(space);
      return true;
    });
  }

  async heartbeat(
    name: string,
    input: { token: string; owner?: string; ttlMs?: number },
  ): Promise<SpaceLease> {
    const checked = validateSpaceName(name);
    const db = await this.open();
    const now = this.now();
    const ttlMs = input.ttlMs ?? this.deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      throw new SpaceUsageError("--ttl must be a positive number of seconds.");
    return this.transaction(db, () => {
      const row = this.lockRow(db, checked);
      if (!row || row.token !== input.token)
        throw new SpaceLeaseError(
          "SPACE_LEASE_LOST",
          `Space "${checked}" is not held by this lease (it was released or taken over).`,
        );
      if (input.owner !== undefined && row.owner !== input.owner)
        throw new SpaceLeaseError(
          "SPACE_LEASE_LOST",
          `Space "${checked}" is held by ${row.owner}, not ${input.owner}.`,
        );
      if (row.expires_at <= now)
        throw new SpaceLeaseError(
          "SPACE_LEASE_EXPIRED",
          `Space "${checked}" lease expired at ${new Date(row.expires_at).toISOString()}; acquire it again with graft space use ${checked}.`,
        );
      const expiresAt = now + ttlMs;
      db.prepare("UPDATE space_locks SET heartbeat_at = ?, expires_at = ? WHERE space = ?").run(
        now,
        expiresAt,
        checked,
      );
      return rowToLease(this.lockRow(db, checked) as LockRow);
    });
  }

  async release(
    name: string,
    input: { token?: string; owner?: string } = {},
  ): Promise<{ name: string; released: boolean }> {
    const checked = validateSpaceName(name);
    const db = await this.open();
    return this.transaction(db, () => {
      const row = this.lockRow(db, checked);
      if (!row) return { name: checked, released: false };
      if (input.token !== undefined && row.token !== input.token)
        throw new SpaceLeaseError(
          "SPACE_LEASE_LOST",
          `Space "${checked}" is held by another lease.`,
        );
      if (input.owner !== undefined && row.owner !== input.owner)
        throw new SpaceLeaseError(
          "SPACE_LEASE_LOST",
          `Space "${checked}" is held by ${row.owner}, not ${input.owner}.`,
        );
      db.prepare("DELETE FROM space_locks WHERE space = ?").run(checked);
      return { name: checked, released: true };
    });
  }

  async stop(name: string = SHARED_SPACE): Promise<StopSpaceResult> {
    const checked = validateSpaceName(name);
    const db = await this.open();
    const row = this.requireSpace(db, checked);
    const kind = row.kind === "isolated" ? "isolated" : "shared";
    const hadLock = this.transaction(db, () => {
      const lock = this.lockRow(db, checked);
      if (!lock) return false;
      db.prepare("DELETE FROM space_locks WHERE space = ?").run(checked);
      return true;
    });
    const now = this.now();
    this.transaction(db, () => {
      db.prepare("UPDATE spaces SET stopped_at = ?, updated_at = ? WHERE name = ?").run(
        now,
        now,
        checked,
      );
    });
    let stoppedProfile = false;
    let profileStop: unknown;
    if (kind === "isolated" && row.profile) {
      const exists = await this.profileExists(row.profile);
      if (exists) {
        profileStop = await this.profiles.stop(row.profile);
        stoppedProfile = true;
      }
    }
    return {
      name: checked,
      kind,
      released: hadLock,
      lockCleared: hadLock,
      stoppedProfile,
      ...(profileStop !== undefined ? { profileStop } : {}),
    };
  }

  private async profileExists(profile: string): Promise<boolean> {
    if (!this.profiles.list) return true;
    try {
      const list = await this.profiles.list();
      return list.some((entry) => entry.name === profile);
    } catch {
      return true;
    }
  }

  async remove(name: string, options: { force?: boolean } = {}): Promise<RemoveSpaceResult> {
    const checked = validateSpaceName(name);
    if (checked === SHARED_SPACE)
      throw new SpaceUsageError(
        "The default Shared Space cannot be removed; it uses your existing Chrome profile and holds no profile folder.",
      );
    const db = await this.open();
    const row = this.requireSpace(db, checked);
    const kind = row.kind === "isolated" ? "isolated" : "shared";
    const now = this.now();
    const leaseCleared = this.transaction(db, () => {
      const lock = this.lockRow(db, checked);
      if (!lock) return false;
      if (this.lockIsLive(lock, now) && options.force !== true)
        throw new SpaceLockedError({
          space: checked,
          holder: lock.owner,
          holderPid: lock.owner_pid,
          session: lock.session,
          expiresAt: lock.expires_at,
        });
      db.prepare("DELETE FROM space_locks WHERE space = ?").run(checked);
      return true;
    });
    let profileRemoved = false;
    if (kind === "isolated" && row.profile) {
      const exists = await this.profileExists(row.profile);
      if (exists) {
        await this.profiles.remove(row.profile);
        profileRemoved = true;
      }
    }
    this.transaction(db, () => {
      db.prepare("DELETE FROM spaces WHERE name = ?").run(checked);
    });
    return {
      name: checked,
      removed: true,
      kind,
      ...(row.profile ? { profile: row.profile } : {}),
      profileRemoved,
      leaseCleared,
    };
  }
}

export { ProfileUsageError };
