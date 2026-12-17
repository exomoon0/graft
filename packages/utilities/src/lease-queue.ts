import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { ensurePrivateDir } from "./fs-util.js";
import {
  runMaintenance,
  safeFilePermissions,
  tuneSqlite,
  type MaintenanceOptions,
  type MaintenanceReport,
} from "./sqlite-util.js";

export type JobStatus = "queued" | "running" | "completed" | "dead_letter";

export interface JobRecord {
  id: string;
  type: string;
  status: JobStatus;
  payload: unknown;
  priority: number;
  dedupeKey: string | null;
  attempts: number;
  maxAttempts: number;
  availableAt: number;
  leaseUntil: number | null;
  workerId: string | null;
  result: unknown;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface EnqueueInput {
  type: string;
  payload?: unknown;
  /** Idempotency key: a queued/running job with the same key wins. */
  dedupeKey?: string;
  /** Higher runs first. Defaults to 0. */
  priority?: number;
  /** Earliest start delay in milliseconds. Defaults to 0. */
  delayMs?: number;
  /** Attempts before dead-lettering. Defaults to the queue default (3). */
  maxAttempts?: number;
}

export interface EnqueueResult {
  job: JobRecord;
  /** True when an active job with the same dedupe key already existed. */
  deduped: boolean;
}

export interface ClaimOptions {
  leaseMs?: number;
  types?: string[];
}

export interface FailOptions {
  retryDelayMs?: number;
}

export interface ReclaimResult {
  requeued: number;
  deadLettered: number;
}

export interface LeaseHeartbeat {
  jobId: string;
  extended: boolean;
  leaseUntil: number | null;
}

export interface ListJobsOptions {
  status?: JobStatus;
  type?: string;
  limit?: number;
}

export interface LeaseQueueStats {
  path: string;
  total: number;
  queued: number;
  running: number;
  completed: number;
  deadLetter: number;
  availableNow: number;
  expiredLeases: number;
  oldestQueuedAgeMs: number;
}

export interface LeaseQueueOptions {
  /** SQLite file. `:memory:` is accepted for tests. */
  path?: string;
  /** Injectable wall clock in milliseconds. */
  clock?: () => number;
  /** Injectable id generator, for deterministic tests. */
  idFactory?: () => string;
  /** Default lease length. Defaults to 10 minutes. */
  leaseMs?: number;
  /** Default attempt ceiling. Defaults to 3. */
  maxAttempts?: number;
  /** First retry delay. Defaults to 1 second. */
  retryBaseMs?: number;
  /** Retry delay ceiling. Defaults to 5 minutes. */
  retryMaxMs?: number;
}

interface JobRow {
  id: string;
  type: string;
  status: string;
  payload: string;
  priority: number;
  dedupe_key: string | null;
  attempts: number;
  max_attempts: number;
  available_at: number;
  lease_until: number | null;
  worker_id: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

const DEFAULT_LEASE_MS = 10 * 60_000;

function withDefault<T>(value: T | undefined, fallback: T): T {
  return value ?? fallback;
}

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function rowToJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    type: row.type,
    status: row.status as JobStatus,
    payload: parseJson(row.payload),
    priority: row.priority,
    dedupeKey: row.dedupe_key,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    availableAt: row.available_at,
    leaseUntil: row.lease_until,
    workerId: row.worker_id,
    result: parseJson(row.result),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function positive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS lease_jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    dedupe_key TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    available_at INTEGER NOT NULL,
    lease_until INTEGER,
    worker_id TEXT,
    result TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS lease_jobs_claim_idx
    ON lease_jobs (status, available_at, priority DESC, created_at ASC);
  CREATE INDEX IF NOT EXISTS lease_jobs_type_idx
    ON lease_jobs (type, status);
  CREATE INDEX IF NOT EXISTS lease_jobs_finished_idx
    ON lease_jobs (status, finished_at);
  CREATE UNIQUE INDEX IF NOT EXISTS lease_jobs_dedupe_idx
    ON lease_jobs (dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
`;

/**
 * Durable SQLite job queue with expiring leases.
 *
 * A worker that dies mid-job leaves a lease behind, and the next `claim()` reclaims it.
 * Expired leases become runnable again, or dead-letter once attempts are exhausted.
 */
export class LeaseQueue {
  readonly path: string;
  private readonly db: Database.Database;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private closed = false;

  constructor(options: LeaseQueueOptions = {}) {
    this.path = options.path ?? ":memory:";
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.leaseMs = positive(options.leaseMs ?? DEFAULT_LEASE_MS, DEFAULT_LEASE_MS);
    this.maxAttempts = positive(options.maxAttempts ?? 3, 3);
    this.retryBaseMs = positive(options.retryBaseMs ?? 1_000, 1_000);
    this.retryMaxMs = positive(options.retryMaxMs ?? 5 * 60_000, 5 * 60_000);
    if (this.path !== ":memory:") ensurePrivateDir(dirname(resolve(this.path)));
    this.db = new Database(this.path);
    tuneSqlite(this.db);
    this.db.exec(SCHEMA);
    if (this.path !== ":memory:") safeFilePermissions(this.path);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("LeaseQueue is closed");
  }

  private read(id: string): JobRecord | null {
    const row = this.db.prepare("SELECT * FROM lease_jobs WHERE id = ?").get(id) as
      JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  /** Re-chmod the database file and sidecars to `0600` / `0700`. */
  secureFiles(): void {
    if (this.path !== ":memory:") safeFilePermissions(this.path);
  }

  get(id: string): JobRecord | null {
    this.assertOpen();
    return this.read(id);
  }

  private activeByDedupe(dedupeKey: string): JobRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM lease_jobs WHERE dedupe_key = ? AND status IN ('queued', 'running') LIMIT 1",
      )
      .get(dedupeKey) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  private enqueueCollision(id: string, dedupeKey: string | null): EnqueueResult {
    if (dedupeKey) {
      const existing = this.activeByDedupe(dedupeKey);
      if (existing) return { job: existing, deduped: true };
    }
    const collision = this.read(id);
    if (collision) return { job: collision, deduped: false };
    throw new Error(`Failed to enqueue job ${id}`);
  }

  enqueue(input: EnqueueInput): EnqueueResult {
    this.assertOpen();
    if (!input.type || typeof input.type !== "string") {
      throw new Error("enqueue needs a non-empty job type");
    }
    const now = this.clock();
    const trimmedKey = input.dedupeKey?.trim();
    const dedupeKey = trimmedKey ? trimmedKey : null;
    if (dedupeKey) {
      const existing = this.activeByDedupe(dedupeKey);
      if (existing) return { job: existing, deduped: true };
    }
    const id = this.idFactory();
    const payload = JSON.stringify(input.payload ?? null);
    const delayMs = Math.max(0, Math.floor(withDefault(input.delayMs, 0)));
    const maxAttempts = positive(
      withDefault(input.maxAttempts, this.maxAttempts),
      this.maxAttempts,
    );
    const rawPriority = withDefault(input.priority, 0);
    const priority = Number.isFinite(rawPriority) ? Math.floor(rawPriority) : 0;
    const insert = this.db
      .prepare(
        `INSERT OR IGNORE INTO lease_jobs (
          id, type, status, payload, priority, dedupe_key, attempts, max_attempts,
          available_at, lease_until, worker_id, result, error, created_at, updated_at, finished_at
        ) VALUES (?, ?, 'queued', ?, ?, ?, 0, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
      )
      .run(id, input.type, payload, priority, dedupeKey, maxAttempts, now + delayMs, now, now);
    if (Number(insert.changes) === 0) return this.enqueueCollision(id, dedupeKey);
    const job = this.read(id);
    if (!job) throw new Error(`Failed to read back enqueued job ${id}`);
    return { job, deduped: false };
  }

  /**
   * Atomically reclaim expired leases and claim one runnable job. A reclaimed
   * job whose attempts are exhausted is dead-lettered instead of retried.
   */
  claim(workerId: string, options: ClaimOptions = {}): JobRecord | null {
    this.assertOpen();
    if (!workerId) throw new Error("claim needs a worker id");
    const leaseMs = positive(options.leaseMs ?? this.leaseMs, this.leaseMs);
    const types = (options.types ?? []).filter((type) => typeof type === "string" && type);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = this.clock();
      this.reclaimWithin(now);
      const filter = types.length > 0 ? ` AND type IN (${types.map(() => "?").join(", ")})` : "";
      const candidate = this.db
        .prepare(
          `SELECT id FROM lease_jobs
           WHERE status = 'queued' AND available_at <= ?${filter}
           ORDER BY priority DESC, created_at ASC, id ASC
           LIMIT 1`,
        )
        .get(now, ...types) as { id: string } | undefined;
      let claimed: JobRecord | null = null;
      if (candidate) {
        const update = this.db
          .prepare(
            `UPDATE lease_jobs
             SET status = 'running', worker_id = ?, attempts = attempts + 1,
                 lease_until = ?, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          )
          .run(workerId, now + leaseMs, now, candidate.id);
        if (Number(update.changes) > 0) claimed = this.read(candidate.id);
      }
      this.db.exec("COMMIT");
      return claimed;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }

  private reclaimWithin(now: number): ReclaimResult {
    const dead = this.db
      .prepare(
        `UPDATE lease_jobs
         SET status = 'dead_letter', worker_id = NULL, lease_until = NULL,
             finished_at = ?, updated_at = ?,
             error = COALESCE(error, 'lease expired')
         WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?
           AND attempts >= max_attempts`,
      )
      .run(now, now, now);
    const requeued = this.db
      .prepare(
        `UPDATE lease_jobs
         SET status = 'queued', worker_id = NULL, lease_until = NULL,
             available_at = ?, updated_at = ?
         WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?`,
      )
      .run(now, now, now);
    return { requeued: Number(requeued.changes), deadLettered: Number(dead.changes) };
  }

  /** Reclaim expired leases without claiming a new job. */
  reclaimExpired(): ReclaimResult {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.reclaimWithin(this.clock());
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }

  /** Extend a lease only while the job is still running and owned by `workerId`. */
  heartbeat(jobId: string, workerId: string, extendMs: number): LeaseHeartbeat {
    this.assertOpen();
    const extension = positive(extendMs, this.leaseMs);
    const now = this.clock();
    const result = this.db
      .prepare(
        `UPDATE lease_jobs
         SET lease_until = MAX(COALESCE(lease_until, ?), ?) + ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND worker_id = ?`,
      )
      .run(now, now, extension, now, jobId, workerId);
    const job = this.read(jobId);
    const extended = Number(result.changes) > 0;
    return { jobId, extended, leaseUntil: job?.leaseUntil ?? null };
  }

  complete(jobId: string, workerId: string, result?: unknown): JobRecord | null {
    this.assertOpen();
    const now = this.clock();
    const update = this.db
      .prepare(
        `UPDATE lease_jobs
         SET status = 'completed', result = ?, error = NULL, worker_id = NULL,
             lease_until = NULL, finished_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND worker_id = ?`,
      )
      .run(result === undefined ? null : JSON.stringify(result), now, now, jobId, workerId);
    return Number(update.changes) > 0 ? this.read(jobId) : null;
  }

  /** Retry with exponential backoff, or dead-letter once attempts are exhausted. */
  fail(
    jobId: string,
    workerId: string,
    error: unknown,
    options: FailOptions = {},
  ): JobRecord | null {
    this.assertOpen();
    const current = this.db
      .prepare("SELECT * FROM lease_jobs WHERE id = ? AND status = 'running' AND worker_id = ?")
      .get(jobId, workerId) as JobRow | undefined;
    if (!current) return null;
    const now = this.clock();
    const message = error instanceof Error ? error.message : String(error ?? "job failed");
    if (current.attempts >= current.max_attempts) {
      this.db
        .prepare(
          `UPDATE lease_jobs
           SET status = 'dead_letter', error = ?, worker_id = NULL, lease_until = NULL,
               finished_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(message, now, now, jobId);
      return this.read(jobId);
    }
    const delay =
      options.retryDelayMs !== undefined
        ? Math.max(0, Math.floor(options.retryDelayMs))
        : this.backoffMs(current.attempts);
    this.db
      .prepare(
        `UPDATE lease_jobs
         SET status = 'queued', error = ?, worker_id = NULL, lease_until = NULL,
             available_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(message, now + delay, now, jobId);
    return this.read(jobId);
  }

  /** Exponential backoff: base * 2^(attempts - 1), capped at retryMaxMs. */
  backoffMs(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    return Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** exponent);
  }

  /** Move a dead-lettered job back to `queued` with a fresh attempt budget. */
  requeueDeadLetter(jobId: string): JobRecord | null {
    this.assertOpen();
    const now = this.clock();
    const update = this.db
      .prepare(
        `UPDATE lease_jobs
         SET status = 'queued', attempts = 0, error = NULL, result = NULL,
             worker_id = NULL, lease_until = NULL, available_at = ?, updated_at = ?,
             finished_at = NULL
         WHERE id = ? AND status = 'dead_letter'`,
      )
      .run(now, now, jobId);
    return Number(update.changes) > 0 ? this.read(jobId) : null;
  }

  stats(): LeaseQueueStats {
    this.assertOpen();
    const now = this.clock();
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM lease_jobs GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    const byStatus = new Map<string, number>();
    let total = 0;
    for (const row of rows) {
      const count = Number(row.count);
      byStatus.set(row.status, count);
      total += count;
    }
    const availableRow = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM lease_jobs WHERE status = 'queued' AND available_at <= ?",
      )
      .get(now) as { count: number };
    const expiredRow = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM lease_jobs WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?",
      )
      .get(now) as { count: number };
    const oldestRow = this.db
      .prepare("SELECT MIN(created_at) AS oldest FROM lease_jobs WHERE status = 'queued'")
      .get() as { oldest: number | null };
    const oldest = oldestRow.oldest;
    return {
      path: this.path,
      total,
      queued: byStatus.get("queued") ?? 0,
      running: byStatus.get("running") ?? 0,
      completed: byStatus.get("completed") ?? 0,
      deadLetter: byStatus.get("dead_letter") ?? 0,
      availableNow: Number(availableRow.count),
      expiredLeases: Number(expiredRow.count),
      oldestQueuedAgeMs: oldest === null ? 0 : Math.max(0, now - oldest),
    };
  }

  list(options: ListJobsOptions = {}): JobRecord[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(10_000, Math.floor(options.limit ?? 50)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) {
      conditions.push("status = ?");
      params.push(options.status);
    }
    if (options.type) {
      conditions.push("type = ?");
      params.push(options.type);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM lease_jobs${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(...params, limit) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  /** Delete finished jobs older than `olderThanMs`. Returns the row count removed. */
  purgeCompleted(olderThanMs: number): number {
    this.assertOpen();
    const cutoff = this.clock() - Math.max(0, Math.floor(olderThanMs));
    const result = this.db
      .prepare(
        `DELETE FROM lease_jobs
         WHERE status = 'completed' AND COALESCE(finished_at, updated_at) <= ?`,
      )
      .run(cutoff);
    return Number(result.changes);
  }

  /** Run SQLite maintenance over the queue database. */
  maintenance(options: MaintenanceOptions = {}): MaintenanceReport {
    this.assertOpen();
    return runMaintenance(this.db, options);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // In-memory databases and read-only mounts have nothing to checkpoint.
    }
    this.db.close();
  }
}
