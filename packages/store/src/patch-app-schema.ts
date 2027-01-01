import type {
  PatchAppEntityRecord,
  PatchAppGrant,
  PatchAppHistoryEntry,
  PatchAppHistoryOutcome,
  PatchAppInstance,
  PatchAppJobState,
  PatchAppLifecycleStatus,
  PatchAppManifest,
  PatchAppRevision,
  PatchAppUninstallMode,
} from "@graft/domain";

export const REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS patch_app_instances (
  instance_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  owner_principal TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'revoked', 'uninstalled')),
  active_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  grants_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paused_at TEXT,
  revoked_at TEXT,
  uninstalled_at TEXT,
  uninstall_mode TEXT CHECK (uninstall_mode IS NULL OR uninstall_mode IN ('keep', 'erase'))
);
CREATE INDEX IF NOT EXISTS patch_app_instances_owner
  ON patch_app_instances(owner_principal, profile_id, status);
CREATE TABLE IF NOT EXISTS patch_app_revisions (
  instance_id TEXT NOT NULL REFERENCES patch_app_instances(instance_id),
  revision_number INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  previous_revision INTEGER,
  installed_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('install', 'upgrade', 'rollback')),
  PRIMARY KEY (instance_id, revision_number)
);
`;

export const INSTANCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_entities (
  entity TEXT NOT NULL,
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  account TEXT NOT NULL,
  site TEXT NOT NULL,
  operation TEXT NOT NULL,
  params_json TEXT NOT NULL,
  condition TEXT,
  source_url TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  value_json TEXT,
  last_good_value_json TEXT,
  last_good_at TEXT,
  previous_value_json TEXT,
  change_delta REAL,
  error_state TEXT,
  error_kind TEXT CHECK (error_kind IS NULL OR error_kind IN ('stale', 'offline', 'error')),
  error_at TEXT,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (entity, item_key)
);
CREATE TABLE IF NOT EXISTS app_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  item_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'stale', 'offline', 'error')),
  value_json TEXT,
  previous_value_json TEXT,
  change_delta REAL,
  error TEXT,
  source_url TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS app_history_entity_key ON app_history(entity, item_key, id);
CREATE TABLE IF NOT EXISTS app_jobs (
  schedule_id TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  target_key TEXT NOT NULL,
  account TEXT NOT NULL,
  site TEXT NOT NULL,
  operation TEXT NOT NULL,
  params_json TEXT NOT NULL,
  interval_ms INTEGER NOT NULL,
  next_due_at TEXT,
  backoff_ms INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  in_flight_run_id TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, target_key)
);
`;

export function buildGrants(manifest: PatchAppManifest, now: string): PatchAppGrant[] {
  const grants: PatchAppGrant[] = [];
  for (const account of manifest.permissions.accounts) {
    for (const op of manifest.permissions.operations) {
      grants.push({
        account,
        site: op.site,
        operation: op.operation,
        effect: "read",
        active: true,
        grantedAt: now,
        revokedAt: null,
      });
    }
  }
  return grants;
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapInstance(row: Record<string, unknown>): PatchAppInstance {
  return {
    instanceId: String(row.instance_id),
    appId: String(row.app_id),
    slug: String(row.slug),
    ownerPrincipal: String(row.owner_principal),
    profileId: String(row.profile_id),
    status: row.status as PatchAppLifecycleStatus,
    activeRevision: Number(row.active_revision),
    revision: Number(row.revision),
    schemaVersion: Number(row.schema_version),
    manifest: parseJson<PatchAppManifest>(String(row.manifest_json), {} as PatchAppManifest),
    grants: parseJson<PatchAppGrant[]>(String(row.grants_json), []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    pausedAt: row.paused_at ? String(row.paused_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    uninstalledAt: row.uninstalled_at ? String(row.uninstalled_at) : null,
    uninstallMode: (row.uninstall_mode as PatchAppUninstallMode | null) ?? null,
  };
}

export function mapRevision(row: Record<string, unknown>): PatchAppRevision {
  return {
    instanceId: String(row.instance_id),
    revisionNumber: Number(row.revision_number),
    appVersion: String(row.app_version),
    schemaVersion: Number(row.schema_version),
    manifest: parseJson<PatchAppManifest>(String(row.manifest_json), {} as PatchAppManifest),
    previousRevision: row.previous_revision === null ? null : Number(row.previous_revision),
    installedAt: String(row.installed_at),
    reason: row.reason as "install" | "upgrade" | "rollback",
  };
}

export function mapEntity(instanceId: string, row: Record<string, unknown>): PatchAppEntityRecord {
  return {
    instanceId,
    entity: String(row.entity),
    key: String(row.item_key),
    title: String(row.title),
    account: String(row.account),
    site: String(row.site),
    operation: String(row.operation),
    params: parseJson<Record<string, unknown>>(String(row.params_json), {}),
    condition: row.condition ? String(row.condition) : null,
    sourceUrl: row.source_url ? String(row.source_url) : null,
    paused: Number(row.paused) === 1,
    value: parseJson<unknown>(row.value_json as string | null, null),
    lastGoodValue: parseJson<unknown>(row.last_good_value_json as string | null, null),
    lastGoodAt: row.last_good_at ? String(row.last_good_at) : null,
    previousValue: parseJson<unknown>(row.previous_value_json as string | null, null),
    changeDelta: row.change_delta === null ? null : Number(row.change_delta),
    errorState: row.error_state ? String(row.error_state) : null,
    errorKind: (row.error_kind as "stale" | "offline" | "error" | null) ?? null,
    errorAt: row.error_at ? String(row.error_at) : null,
    updatedAt: String(row.updated_at),
    revision: Number(row.revision),
  };
}

export function mapHistory(instanceId: string, row: Record<string, unknown>): PatchAppHistoryEntry {
  return {
    id: Number(row.id),
    instanceId,
    entity: String(row.entity),
    key: String(row.item_key),
    outcome: row.outcome as PatchAppHistoryOutcome,
    value: parseJson<unknown>(row.value_json as string | null, null),
    previousValue: parseJson<unknown>(row.previous_value_json as string | null, null),
    changeDelta: row.change_delta === null ? null : Number(row.change_delta),
    error: row.error ? String(row.error) : null,
    sourceUrl: row.source_url ? String(row.source_url) : null,
    recordedAt: String(row.recorded_at),
  };
}

export function mapJob(instanceId: string, row: Record<string, unknown>): PatchAppJobState {
  return {
    instanceId,
    scheduleId: String(row.schedule_id),
    targetEntity: String(row.target_entity),
    targetKey: String(row.target_key),
    account: String(row.account),
    site: String(row.site),
    operation: String(row.operation),
    params: parseJson<Record<string, unknown>>(String(row.params_json), {}),
    intervalMs: Number(row.interval_ms),
    nextDueAt: row.next_due_at ? String(row.next_due_at) : null,
    backoffMs: Number(row.backoff_ms),
    consecutiveFailures: Number(row.consecutive_failures),
    inFlightRunId: row.in_flight_run_id ? String(row.in_flight_run_id) : null,
    lastAttemptAt: row.last_attempt_at ? String(row.last_attempt_at) : null,
    lastSuccessAt: row.last_success_at ? String(row.last_success_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    paused: Number(row.paused) === 1,
    updatedAt: String(row.updated_at),
  };
}
