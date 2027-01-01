import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  isSafeSourceUrl,
  validatePatchAppManifest,
  type PatchAppEntityRecord,
  type PatchAppHistoryOutcome,
  type PatchAppInstance,
  type PatchAppJobState,
  type PatchAppOwnerContext,
  type PatchAppSnapshot,
  type PatchAppUninstallMode,
} from "@graft/domain";
import {
  applyMigrationsToRowValue,
  computeChangeDelta,
  planSchemaMigrations,
} from "./patch-app-migrations.js";
import {
  INSTANCE_SCHEMA,
  REGISTRY_SCHEMA,
  buildGrants,
  mapEntity,
  mapHistory,
  mapInstance,
  mapJob,
  mapRevision,
  parseJson,
} from "./patch-app-schema.js";

export class PatchAppError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "PatchAppError";
  }
}

export interface InstallPatchAppInput {
  owner: PatchAppOwnerContext;
  manifest: unknown;
  instanceId?: string | undefined;
}

export interface UpsertPatchAppItemInput {
  entity: string;
  key: string;
  title: string;
  account: string;
  site: string;
  operation: string;
  params?: Record<string, unknown> | undefined;
  condition?: string | null | undefined;
  sourceUrl?: string | null | undefined;
  paused?: boolean | undefined;
  intervalMs?: number | undefined;
  expectedRevision?: number | undefined;
}

export interface RecordRefreshInput {
  entity: string;
  key: string;
  runId: string;
  outcome: PatchAppHistoryOutcome;
  value?: unknown;
  error?: string | null | undefined;
  sourceUrl?: string | null | undefined;
  scheduleId?: string | undefined;
  intervalMs?: number | undefined;
  maxBackoffMs?: number | undefined;
}

export class SqlitePatchAppStore {
  private readonly rootDir: string;
  private readonly registry: Database.Database;
  private readonly instanceDbs = new Map<string, Database.Database>();

  constructor(
    dataDirectory: string,
    private readonly clock: () => number = Date.now,
  ) {
    this.rootDir = join(dataDirectory, "patch-apps");
    mkdirSync(join(this.rootDir, "instances"), { recursive: true });
    this.registry = new Database(join(this.rootDir, "registry.sqlite"));
    this.registry.pragma("journal_mode = WAL");
    this.registry.pragma("foreign_keys = ON");
    this.registry.exec(REGISTRY_SCHEMA);
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  instanceDirectory(instanceId: string): string {
    return join(this.rootDir, "instances", instanceId);
  }

  instanceDbPath(instanceId: string): string {
    return join(this.instanceDirectory(instanceId), "state.sqlite");
  }

  private snapshotPath(instanceId: string, revisionNumber: number): string {
    return join(this.instanceDirectory(instanceId), `state.rev-${revisionNumber}.sqlite`);
  }

  private openInstanceDb(instanceId: string): Database.Database {
    const existing = this.instanceDbs.get(instanceId);
    if (existing) return existing;
    mkdirSync(this.instanceDirectory(instanceId), { recursive: true });
    const db = new Database(this.instanceDbPath(instanceId));
    db.pragma("journal_mode = WAL");
    db.exec(INSTANCE_SCHEMA);
    this.instanceDbs.set(instanceId, db);
    return db;
  }

  private closeInstanceDb(instanceId: string): void {
    const db = this.instanceDbs.get(instanceId);
    if (!db) return;
    db.close();
    this.instanceDbs.delete(instanceId);
  }

  close(): void {
    for (const db of this.instanceDbs.values()) db.close();
    this.instanceDbs.clear();
    this.registry.close();
  }

  private requireOwned(owner: PatchAppOwnerContext, instanceId: string): PatchAppInstance {
    const row = this.registry
      .prepare("SELECT * FROM patch_app_instances WHERE instance_id = ?")
      .get(instanceId) as Record<string, unknown> | undefined;
    if (!row) throw new PatchAppError(404, `patch app ${instanceId} not found`);
    const instance = mapInstance(row);
    if (
      instance.ownerPrincipal !== owner.ownerPrincipal ||
      instance.profileId !== owner.profileId
    ) {
      throw new PatchAppError(403, "cross-profile or wrong-owner access denied");
    }
    return instance;
  }

  private assertGrant(
    instance: PatchAppInstance,
    account: string,
    site: string,
    operation: string,
  ): void {
    if (instance.status === "revoked" || instance.status === "uninstalled") {
      throw new PatchAppError(403, `patch app is ${instance.status}`);
    }
    const grant = instance.grants.find(
      (g) =>
        g.active &&
        g.account === account &&
        g.site === site &&
        g.operation === operation &&
        g.effect === "read",
    );
    if (!grant) {
      throw new PatchAppError(
        403,
        `no active read grant for account="${account}" op="${site}:${operation}"`,
      );
    }
  }

  private bumpRevision(instanceId: string, now: string): number {
    this.registry
      .prepare(
        "UPDATE patch_app_instances SET revision = revision + 1, updated_at = ? WHERE instance_id = ?",
      )
      .run(now, instanceId);
    const row = this.registry
      .prepare("SELECT revision FROM patch_app_instances WHERE instance_id = ?")
      .get(instanceId) as { revision: number };
    return row.revision;
  }

  listInstances(owner: PatchAppOwnerContext): PatchAppInstance[] {
    const rows = this.registry
      .prepare(
        "SELECT * FROM patch_app_instances WHERE owner_principal = ? AND profile_id = ? ORDER BY created_at DESC",
      )
      .all(owner.ownerPrincipal, owner.profileId) as Array<Record<string, unknown>>;
    return rows.map(mapInstance);
  }

  listActiveInstancesAll(): PatchAppInstance[] {
    const rows = this.registry
      .prepare("SELECT * FROM patch_app_instances WHERE status = 'active'")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapInstance);
  }

  getInstance(owner: PatchAppOwnerContext, instanceId: string): PatchAppInstance {
    return this.requireOwned(owner, instanceId);
  }

  getInstanceSystem(instanceId: string): PatchAppInstance | undefined {
    const row = this.registry
      .prepare("SELECT * FROM patch_app_instances WHERE instance_id = ?")
      .get(instanceId) as Record<string, unknown> | undefined;
    return row ? mapInstance(row) : undefined;
  }

  install(input: InstallPatchAppInput): PatchAppInstance {
    const validated = validatePatchAppManifest(input.manifest);
    if (!validated.ok) throw new PatchAppError(400, validated.errors.join("; "));
    const manifest = validated.manifest;
    const ownerPrincipal = input.owner.ownerPrincipal.trim();
    const profileId = input.owner.profileId.trim();
    if (!ownerPrincipal || !profileId)
      throw new PatchAppError(403, "ownerPrincipal and profileId are required");
    const instanceId = input.instanceId?.trim() || `app_${randomUUID().slice(0, 12)}`;
    const now = this.nowIso();
    const grants = buildGrants(manifest, now);
    this.registry.transaction(() => {
      this.registry
        .prepare(
          `INSERT INTO patch_app_instances (instance_id, app_id, slug, owner_principal, profile_id, status,
           active_revision, revision, schema_version, manifest_json, grants_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', 1, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          instanceId,
          manifest.appId,
          manifest.slug,
          ownerPrincipal,
          profileId,
          manifest.schemaVersion,
          JSON.stringify(manifest),
          JSON.stringify(grants),
          now,
          now,
        );
      this.registry
        .prepare(
          `INSERT INTO patch_app_revisions (instance_id, revision_number, app_version, schema_version, manifest_json, previous_revision, installed_at, reason)
           VALUES (?, 1, ?, ?, ?, NULL, ?, 'install')`,
        )
        .run(instanceId, manifest.version, manifest.schemaVersion, JSON.stringify(manifest), now);
    })();
    this.openInstanceDb(instanceId)
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)")
      .run("schemaVersion", String(manifest.schemaVersion));
    return this.requireOwned(input.owner, instanceId);
  }

  readSnapshot(
    owner: PatchAppOwnerContext,
    instanceId: string,
    sinceRevision?: number,
  ): PatchAppSnapshot {
    const instance = this.requireOwned(owner, instanceId);
    if (sinceRevision !== undefined && sinceRevision >= instance.revision) {
      return {
        instance,
        revision: instance.revision,
        changed: false,
        revisions: [],
        items: [],
        history: [],
        jobs: [],
      };
    }
    const revisions = (
      this.registry
        .prepare(
          "SELECT * FROM patch_app_revisions WHERE instance_id = ? ORDER BY revision_number DESC",
        )
        .all(instanceId) as Array<Record<string, unknown>>
    ).map(mapRevision);
    if (!existsSync(this.instanceDbPath(instanceId))) {
      return {
        instance,
        revision: instance.revision,
        changed: true,
        revisions,
        items: [],
        history: [],
        jobs: [],
      };
    }
    const db = this.openInstanceDb(instanceId);
    const items = (
      db.prepare("SELECT * FROM app_entities ORDER BY entity ASC, item_key ASC").all() as Array<
        Record<string, unknown>
      >
    ).map((row) => mapEntity(instanceId, row));
    const history = (
      db.prepare("SELECT * FROM app_history ORDER BY id DESC LIMIT 200").all() as Array<
        Record<string, unknown>
      >
    ).map((row) => mapHistory(instanceId, row));
    const jobs = (
      db.prepare("SELECT * FROM app_jobs ORDER BY schedule_id ASC, target_key ASC").all() as Array<
        Record<string, unknown>
      >
    ).map((row) => mapJob(instanceId, row));
    return {
      instance,
      revision: instance.revision,
      changed: true,
      revisions,
      items,
      history,
      jobs,
    };
  }

  private assertUpsertAllowed(
    owner: PatchAppOwnerContext,
    instance: PatchAppInstance,
    input: UpsertPatchAppItemInput,
  ): void {
    if (input.expectedRevision !== undefined && input.expectedRevision !== instance.revision) {
      throw new PatchAppError(
        409,
        `revision conflict: expected ${input.expectedRevision}, current ${instance.revision}`,
      );
    }
    if (!instance.manifest.permissions.entities.includes(input.entity)) {
      throw new PatchAppError(403, `entity "${input.entity}" is not declared in manifest`);
    }
    if (owner.account && owner.account !== input.account) {
      throw new PatchAppError(403, `account mismatch: expected "${owner.account}"`);
    }
    this.assertGrant(instance, input.account, input.site, input.operation);
    if (
      input.sourceUrl !== undefined &&
      input.sourceUrl !== null &&
      !isSafeSourceUrl(input.sourceUrl)
    ) {
      throw new PatchAppError(400, "sourceUrl must be an http:// or https:// URL");
    }
  }

  upsertItem(
    owner: PatchAppOwnerContext,
    instanceId: string,
    input: UpsertPatchAppItemInput,
  ): { item: PatchAppEntityRecord; revision: number } {
    const instance = this.requireOwned(owner, instanceId);
    this.assertUpsertAllowed(owner, instance, input);
    const now = this.nowIso();
    const db = this.openInstanceDb(instanceId);
    const nextRev = instance.revision + 1;
    const defaultSched = instance.manifest.permissions.schedules.find(
      (s) =>
        s.targetEntity === input.entity && s.site === input.site && s.operation === input.operation,
    );
    const intervalMs = input.intervalMs ?? defaultSched?.intervalMs ?? 60_000;
    const scheduleId = defaultSched?.scheduleId ?? `watch:${input.entity}`;
    db.transaction(() => {
      db.prepare(
        `INSERT INTO app_entities (entity, item_key, title, account, site, operation, params_json, condition, source_url, paused, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity, item_key) DO UPDATE SET title=excluded.title, account=excluded.account, site=excluded.site,
         operation=excluded.operation, params_json=excluded.params_json, condition=excluded.condition, source_url=excluded.source_url,
         paused=excluded.paused, updated_at=excluded.updated_at, revision=excluded.revision`,
      ).run(
        input.entity,
        input.key,
        input.title.trim(),
        input.account,
        input.site,
        input.operation,
        JSON.stringify(input.params ?? {}),
        input.condition ?? null,
        input.sourceUrl ?? null,
        input.paused ? 1 : 0,
        now,
        nextRev,
      );
      db.prepare(
        `INSERT INTO app_jobs (schedule_id, target_entity, target_key, account, site, operation, params_json, interval_ms, next_due_at, paused, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(schedule_id, target_key) DO UPDATE SET account=excluded.account, site=excluded.site, operation=excluded.operation,
         params_json=excluded.params_json, interval_ms=excluded.interval_ms, paused=excluded.paused, updated_at=excluded.updated_at`,
      ).run(
        scheduleId,
        input.entity,
        input.key,
        input.account,
        input.site,
        input.operation,
        JSON.stringify(input.params ?? {}),
        intervalMs,
        input.paused ? null : now,
        input.paused ? 1 : 0,
        now,
      );
    })();
    const revision = this.bumpRevision(instanceId, now);
    const row = db
      .prepare("SELECT * FROM app_entities WHERE entity = ? AND item_key = ?")
      .get(input.entity, input.key) as Record<string, unknown>;
    return { item: mapEntity(instanceId, row), revision };
  }

  deleteItem(
    owner: PatchAppOwnerContext,
    instanceId: string,
    entity: string,
    key: string,
  ): { deleted: boolean; revision: number } {
    const instance = this.requireOwned(owner, instanceId);
    if (instance.status === "revoked" || instance.status === "uninstalled")
      throw new PatchAppError(403, `patch app is ${instance.status}`);
    const db = this.openInstanceDb(instanceId);
    const now = this.nowIso();
    let changes = 0;
    db.transaction(() => {
      changes = db
        .prepare("DELETE FROM app_entities WHERE entity = ? AND item_key = ?")
        .run(entity, key).changes;
      db.prepare("DELETE FROM app_jobs WHERE target_entity = ? AND target_key = ?").run(
        entity,
        key,
      );
    })();
    return {
      deleted: changes > 0,
      revision: changes > 0 ? this.bumpRevision(instanceId, now) : instance.revision,
    };
  }

  tryClaimJob(instanceId: string, scheduleId: string, targetKey: string, runId: string): boolean {
    const instance = this.getInstanceSystem(instanceId);
    if (!instance || instance.status !== "active") return false;
    const now = this.nowIso();
    return (
      this.openInstanceDb(instanceId)
        .prepare(
          `UPDATE app_jobs SET in_flight_run_id = ?, last_attempt_at = ?, updated_at = ?
           WHERE schedule_id = ? AND target_key = ? AND paused = 0 AND in_flight_run_id IS NULL`,
        )
        .run(runId, now, now, scheduleId, targetKey).changes === 1
    );
  }

  private commitOkRefresh(
    db: Database.Database,
    input: RecordRefreshInput,
    lastGood: unknown,
    safeSource: string | null,
    now: string,
    nextRev: number,
  ): void {
    const delta = computeChangeDelta(lastGood, input.value);
    db.prepare(
      `UPDATE app_entities SET previous_value_json=last_good_value_json, value_json=?, last_good_value_json=?,
       last_good_at=?, change_delta=?, error_state=NULL, error_kind=NULL, error_at=NULL, source_url=?, updated_at=?, revision=?
       WHERE entity=? AND item_key=?`,
    ).run(
      JSON.stringify(input.value ?? null),
      JSON.stringify(input.value ?? null),
      now,
      delta,
      safeSource,
      now,
      nextRev,
      input.entity,
      input.key,
    );
    db.prepare(
      `INSERT INTO app_history (entity, item_key, outcome, value_json, previous_value_json, change_delta, error, source_url, recorded_at)
       VALUES (?, ?, 'ok', ?, ?, ?, NULL, ?, ?)`,
    ).run(
      input.entity,
      input.key,
      JSON.stringify(input.value ?? null),
      JSON.stringify(lastGood),
      delta,
      safeSource,
      now,
    );
    if (input.scheduleId) {
      db.prepare(
        `UPDATE app_jobs SET in_flight_run_id=NULL, backoff_ms=0, consecutive_failures=0, next_due_at=?, last_success_at=?, last_error=NULL, updated_at=?
         WHERE schedule_id=? AND target_key=?`,
      ).run(
        new Date(this.clock() + (input.intervalMs ?? 60_000)).toISOString(),
        now,
        now,
        input.scheduleId,
        input.key,
      );
    }
  }

  private commitErrorRefresh(
    db: Database.Database,
    input: RecordRefreshInput,
    lastGood: unknown,
    safeSource: string | null,
    now: string,
    nextRev: number,
    maxBackoffMs: number,
  ): void {
    const errorText = (input.error ?? input.outcome).slice(0, 500);
    db.prepare(
      "UPDATE app_entities SET error_state=?, error_kind=?, error_at=?, updated_at=?, revision=? WHERE entity=? AND item_key=?",
    ).run(errorText, input.outcome, now, now, nextRev, input.entity, input.key);
    db.prepare(
      `INSERT INTO app_history (entity, item_key, outcome, value_json, previous_value_json, change_delta, error, source_url, recorded_at)
       VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, ?)`,
    ).run(
      input.entity,
      input.key,
      input.outcome,
      JSON.stringify(lastGood),
      errorText,
      safeSource,
      now,
    );
    if (input.scheduleId) {
      const job = db
        .prepare(
          "SELECT consecutive_failures, interval_ms FROM app_jobs WHERE schedule_id=? AND target_key=?",
        )
        .get(input.scheduleId, input.key) as
        { consecutive_failures: number; interval_ms: number } | undefined;
      const failures = (job?.consecutive_failures ?? 0) + 1;
      const backoffMs = Math.min(
        (job?.interval_ms ?? input.intervalMs ?? 60_000) * Math.pow(2, failures - 1),
        maxBackoffMs,
      );
      db.prepare(
        `UPDATE app_jobs SET in_flight_run_id=NULL, backoff_ms=?, consecutive_failures=?, next_due_at=?, last_error=?, updated_at=?
         WHERE schedule_id=? AND target_key=?`,
      ).run(
        backoffMs,
        failures,
        new Date(this.clock() + backoffMs).toISOString(),
        errorText,
        now,
        input.scheduleId,
        input.key,
      );
    }
  }

  recordRefreshResult(
    instanceId: string,
    input: RecordRefreshInput,
  ): { committed: boolean; revision: number } {
    const instance = this.getInstanceSystem(instanceId);
    if (!instance || instance.status !== "active")
      return { committed: false, revision: instance?.revision ?? 0 };
    const db = this.openInstanceDb(instanceId);
    const now = this.nowIso();
    const maxBackoffMs = input.maxBackoffMs ?? 3_600_000;
    const nextRev = instance.revision + 1;
    let committed = false;
    db.transaction(() => {
      const entityRow = db
        .prepare("SELECT * FROM app_entities WHERE entity = ? AND item_key = ?")
        .get(input.entity, input.key) as Record<string, unknown> | undefined;
      if (!entityRow) return;
      const safeSource =
        input.sourceUrl && isSafeSourceUrl(input.sourceUrl)
          ? input.sourceUrl
          : entityRow.source_url
            ? String(entityRow.source_url)
            : null;
      const lastGood = parseJson<unknown>(entityRow.last_good_value_json as string | null, null);
      if (input.outcome === "ok")
        this.commitOkRefresh(db, input, lastGood, safeSource, now, nextRev);
      else this.commitErrorRefresh(db, input, lastGood, safeSource, now, nextRev, maxBackoffMs);
      committed = true;
    })();
    return {
      committed,
      revision: committed ? this.bumpRevision(instanceId, now) : instance.revision,
    };
  }

  releaseInterruptedJobs(instanceId: string): number {
    if (!existsSync(this.instanceDbPath(instanceId))) return 0;
    const db = this.openInstanceDb(instanceId);
    const now = this.nowIso();
    const res = db
      .prepare(
        `UPDATE app_jobs SET in_flight_run_id=NULL, last_error=COALESCE(last_error, 'INTERRUPTED_BY_RESTART'),
         next_due_at=CASE WHEN paused=0 THEN ? ELSE next_due_at END, updated_at=? WHERE in_flight_run_id IS NOT NULL`,
      )
      .run(now, now);
    db.prepare(
      "UPDATE app_jobs SET next_due_at=?, updated_at=? WHERE paused=0 AND next_due_at IS NOT NULL AND next_due_at < ?",
    ).run(now, now, now);
    return res.changes;
  }

  listJobs(instanceId: string): PatchAppJobState[] {
    if (!existsSync(this.instanceDbPath(instanceId))) return [];
    return (
      this.openInstanceDb(instanceId)
        .prepare("SELECT * FROM app_jobs ORDER BY schedule_id ASC, target_key ASC")
        .all() as Array<Record<string, unknown>>
    ).map((row) => mapJob(instanceId, row));
  }

  setPaused(
    owner: PatchAppOwnerContext,
    instanceId: string,
    paused: boolean,
    targetKey?: string,
  ): PatchAppInstance {
    const instance = this.requireOwned(owner, instanceId);
    if (instance.status === "revoked" || instance.status === "uninstalled")
      throw new PatchAppError(403, `cannot pause/resume a ${instance.status} app`);
    const now = this.nowIso();
    const db = this.openInstanceDb(instanceId);
    if (targetKey) {
      db.transaction(() => {
        db.prepare("UPDATE app_entities SET paused=?, updated_at=? WHERE item_key=?").run(
          paused ? 1 : 0,
          now,
          targetKey,
        );
        db.prepare(
          "UPDATE app_jobs SET paused=?, in_flight_run_id=NULL, next_due_at=CASE WHEN ?=1 THEN NULL ELSE ? END, updated_at=? WHERE target_key=?",
        ).run(paused ? 1 : 0, paused ? 1 : 0, now, now, targetKey);
      })();
      this.bumpRevision(instanceId, now);
      return this.requireOwned(owner, instanceId);
    }
    db.prepare(
      "UPDATE app_jobs SET paused=?, in_flight_run_id=NULL, next_due_at=CASE WHEN ?=1 THEN NULL ELSE ? END, updated_at=?",
    ).run(paused ? 1 : 0, paused ? 1 : 0, now, now);
    this.registry
      .prepare(
        "UPDATE patch_app_instances SET status=?, paused_at=?, revision=revision+1, updated_at=? WHERE instance_id=?",
      )
      .run(paused ? "paused" : "active", paused ? now : null, now, instanceId);
    return this.requireOwned(owner, instanceId);
  }

  upgrade(owner: PatchAppOwnerContext, instanceId: string, rawManifest: unknown): PatchAppInstance {
    const instance = this.requireOwned(owner, instanceId);
    if (instance.status === "revoked" || instance.status === "uninstalled")
      throw new PatchAppError(403, `cannot upgrade a ${instance.status} app`);
    const validated = validatePatchAppManifest(rawManifest);
    if (!validated.ok) throw new PatchAppError(400, validated.errors.join("; "));
    const manifest = validated.manifest;
    if (manifest.appId !== instance.appId)
      throw new PatchAppError(400, "upgrade manifest appId must match installed instance");
    const planResult = planSchemaMigrations(
      instance.schemaVersion,
      manifest.schemaVersion,
      manifest.migrations,
    );
    if (!planResult.ok) throw new PatchAppError(400, planResult.error);
    const db = this.openInstanceDb(instanceId);
    db.pragma("wal_checkpoint(TRUNCATE)");
    copyFileSync(
      this.instanceDbPath(instanceId),
      this.snapshotPath(instanceId, instance.activeRevision),
    );
    const now = this.nowIso();
    const nextRev =
      (
        this.registry
          .prepare(
            "SELECT MAX(revision_number) AS maxRev FROM patch_app_revisions WHERE instance_id=?",
          )
          .get(instanceId) as { maxRev: number }
      ).maxRev + 1;
    db.transaction(() => {
      if (planResult.plan.length > 0) {
        const rows = db
          .prepare("SELECT entity, item_key, value_json, last_good_value_json FROM app_entities")
          .all() as Array<{
          entity: string;
          item_key: string;
          value_json: string | null;
          last_good_value_json: string | null;
        }>;
        const upd = db.prepare(
          "UPDATE app_entities SET value_json=?, last_good_value_json=?, updated_at=? WHERE entity=? AND item_key=?",
        );
        for (const row of rows) {
          upd.run(
            JSON.stringify(
              applyMigrationsToRowValue(
                row.entity,
                parseJson<unknown>(row.value_json, null),
                planResult.plan,
              ),
            ),
            JSON.stringify(
              applyMigrationsToRowValue(
                row.entity,
                parseJson<unknown>(row.last_good_value_json, null),
                planResult.plan,
              ),
            ),
            now,
            row.entity,
            row.item_key,
          );
        }
      }
      db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)").run(
        "schemaVersion",
        String(manifest.schemaVersion),
      );
    })();
    const grants = buildGrants(manifest, now);
    this.registry.transaction(() => {
      this.registry
        .prepare(
          `INSERT INTO patch_app_revisions (instance_id, revision_number, app_version, schema_version, manifest_json, previous_revision, installed_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'upgrade')`,
        )
        .run(
          instanceId,
          nextRev,
          manifest.version,
          manifest.schemaVersion,
          JSON.stringify(manifest),
          instance.activeRevision,
          now,
        );
      this.registry
        .prepare(
          `UPDATE patch_app_instances SET active_revision=?, revision=revision+1, schema_version=?, manifest_json=?, grants_json=?, updated_at=? WHERE instance_id=?`,
        )
        .run(
          nextRev,
          manifest.schemaVersion,
          JSON.stringify(manifest),
          JSON.stringify(grants),
          now,
          instanceId,
        );
    })();
    return this.requireOwned(owner, instanceId);
  }

  rollback(
    owner: PatchAppOwnerContext,
    instanceId: string,
    targetRevision?: number,
  ): PatchAppInstance {
    const instance = this.requireOwned(owner, instanceId);
    const activeRow = this.registry
      .prepare("SELECT * FROM patch_app_revisions WHERE instance_id=? AND revision_number=?")
      .get(instanceId, instance.activeRevision) as Record<string, unknown> | undefined;
    const revNum =
      targetRevision ??
      (activeRow && activeRow.previous_revision !== null
        ? Number(activeRow.previous_revision)
        : undefined);
    if (!revNum) throw new PatchAppError(400, "no previous revision available to roll back to");
    const targetRow = this.registry
      .prepare("SELECT * FROM patch_app_revisions WHERE instance_id=? AND revision_number=?")
      .get(instanceId, revNum) as Record<string, unknown> | undefined;
    if (!targetRow) throw new PatchAppError(404, `revision ${revNum} not found`);
    const target = mapRevision(targetRow);
    const snapFile = this.snapshotPath(instanceId, revNum);
    if (existsSync(snapFile)) {
      this.closeInstanceDb(instanceId);
      const dbPath = this.instanceDbPath(instanceId);
      for (const suffix of ["-wal", "-shm"])
        if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix, { force: true });
      copyFileSync(snapFile, dbPath);
      this.openInstanceDb(instanceId);
    }
    const now = this.nowIso();
    this.registry
      .prepare(
        `UPDATE patch_app_instances SET active_revision=?, revision=revision+1, schema_version=?, manifest_json=?, grants_json=?, updated_at=? WHERE instance_id=?`,
      )
      .run(
        revNum,
        target.schemaVersion,
        JSON.stringify(target.manifest),
        JSON.stringify(buildGrants(target.manifest, now)),
        now,
        instanceId,
      );
    return this.requireOwned(owner, instanceId);
  }

  revoke(owner: PatchAppOwnerContext, instanceId: string): PatchAppInstance {
    const instance = this.requireOwned(owner, instanceId);
    const now = this.nowIso();
    const revokedGrants = instance.grants.map((g) => ({
      ...g,
      active: false,
      revokedAt: g.revokedAt ?? now,
    }));
    if (existsSync(this.instanceDbPath(instanceId))) {
      this.openInstanceDb(instanceId)
        .prepare(
          "UPDATE app_jobs SET paused=1, in_flight_run_id=NULL, next_due_at=NULL, updated_at=?",
        )
        .run(now);
    }
    this.registry
      .prepare(
        "UPDATE patch_app_instances SET status='revoked', revoked_at=?, grants_json=?, revision=revision+1, updated_at=? WHERE instance_id=?",
      )
      .run(now, JSON.stringify(revokedGrants), now, instanceId);
    return this.requireOwned(owner, instanceId);
  }

  uninstall(
    owner: PatchAppOwnerContext,
    instanceId: string,
    mode: PatchAppUninstallMode,
  ): { instance: PatchAppInstance; dataErased: boolean } {
    if (mode !== "keep" && mode !== "erase")
      throw new PatchAppError(400, 'uninstall mode must be "keep" or "erase"');
    const instance = this.requireOwned(owner, instanceId);
    const now = this.nowIso();
    const revokedGrants = instance.grants.map((g) => ({
      ...g,
      active: false,
      revokedAt: g.revokedAt ?? now,
    }));
    if (existsSync(this.instanceDbPath(instanceId))) {
      this.openInstanceDb(instanceId)
        .prepare(
          "UPDATE app_jobs SET paused=1, in_flight_run_id=NULL, next_due_at=NULL, updated_at=?",
        )
        .run(now);
    }
    let dataErased = false;
    if (mode === "erase") {
      this.closeInstanceDb(instanceId);
      const dir = this.instanceDirectory(instanceId);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
        dataErased = true;
      }
    }
    this.registry
      .prepare(
        `UPDATE patch_app_instances SET status='uninstalled', revoked_at=COALESCE(revoked_at, ?), uninstalled_at=?, uninstall_mode=?, grants_json=?, revision=revision+1, updated_at=? WHERE instance_id=?`,
      )
      .run(now, now, mode, JSON.stringify(revokedGrants), now, instanceId);
    return { instance: this.requireOwned(owner, instanceId), dataErased };
  }
}
