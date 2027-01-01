// Persistent personal software contracts for local Patch apps.
// Pure domain types and declarative validation: zero runtime side effects,
// zero arbitrary code execution, zero remote writes, zero ambient secrets.

export const PATCH_APP_MANIFEST_VERSION = 1 as const;
export const PATCH_APP_MIN_INTERVAL_MS = 1_000;
export const PATCH_APP_MAX_BACKOFF_MS = 60 * 60 * 1_000;

const APP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
const IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SECRET_KEY_PATTERN =
  /(?:^|[_-])(secret|token|password|passwd|apikey|api_key|authorization|cookie|bearer|credential|private_key)(?:$|[_-])/i;
const CODE_PATTERN =
  /\b(?:eval|Function|import|require|fetch|XMLHttpRequest|process|globalThis|__proto__|constructor|prototype)\s*[.(]/;

export type PatchAppLifecycleStatus = "active" | "paused" | "revoked" | "uninstalled";
export type PatchAppHistoryOutcome = "ok" | "stale" | "offline" | "error";
export type PatchAppUninstallMode = "keep" | "erase";

export interface PatchAppOperationPermission {
  site: string;
  operation: string;
  effect: "read";
}

export interface PatchAppSchedule {
  scheduleId: string;
  intervalMs: number;
  targetEntity: string;
  site: string;
  operation: string;
  params?: Record<string, unknown>;
}

/**
 * Declarative schema migration steps only. No JavaScript or SQL strings are ever
 * accepted in a manifest so untrusted data cannot execute arbitrary code.
 */
export type PatchAppMigrationStep =
  | { kind: "addField"; entity: string; field: string; defaultValue: unknown }
  | { kind: "renameField"; entity: string; from: string; to: string }
  | { kind: "removeField"; entity: string; field: string }
  | { kind: "setDefault"; entity: string; field: string; defaultValue: unknown };

export interface PatchAppSchemaMigration {
  fromVersion: number;
  toVersion: number;
  steps: PatchAppMigrationStep[];
}

export interface PatchAppManifest {
  manifestVersion: typeof PATCH_APP_MANIFEST_VERSION;
  appId: string;
  slug: string;
  name: string;
  description?: string;
  version: string;
  schemaVersion: number;
  entry: string;
  permissions: {
    operations: PatchAppOperationPermission[];
    accounts: string[];
    entities: string[];
    schedules: PatchAppSchedule[];
  };
  migrations?: PatchAppSchemaMigration[];
}

export interface PatchAppGrant {
  account: string;
  site: string;
  operation: string;
  effect: "read";
  active: boolean;
  grantedAt: string;
  revokedAt: string | null;
}

export interface PatchAppInstance {
  instanceId: string;
  appId: string;
  slug: string;
  ownerPrincipal: string;
  profileId: string;
  status: PatchAppLifecycleStatus;
  activeRevision: number;
  revision: number;
  schemaVersion: number;
  manifest: PatchAppManifest;
  grants: PatchAppGrant[];
  createdAt: string;
  updatedAt: string;
  pausedAt: string | null;
  revokedAt: string | null;
  uninstalledAt: string | null;
  uninstallMode: PatchAppUninstallMode | null;
}

export interface PatchAppRevision {
  instanceId: string;
  revisionNumber: number;
  appVersion: string;
  schemaVersion: number;
  manifest: PatchAppManifest;
  previousRevision: number | null;
  installedAt: string;
  reason: "install" | "upgrade" | "rollback";
}

export interface PatchAppEntityRecord {
  instanceId: string;
  entity: string;
  key: string;
  title: string;
  account: string;
  site: string;
  operation: string;
  params: Record<string, unknown>;
  condition: string | null;
  sourceUrl: string | null;
  paused: boolean;
  value: unknown;
  lastGoodValue: unknown;
  lastGoodAt: string | null;
  previousValue: unknown;
  changeDelta: number | null;
  errorState: string | null;
  errorKind: "stale" | "offline" | "error" | null;
  errorAt: string | null;
  updatedAt: string;
  revision: number;
}

export interface PatchAppHistoryEntry {
  id: number;
  instanceId: string;
  entity: string;
  key: string;
  outcome: PatchAppHistoryOutcome;
  value: unknown;
  previousValue: unknown;
  changeDelta: number | null;
  error: string | null;
  sourceUrl: string | null;
  recordedAt: string;
}

export interface PatchAppJobState {
  instanceId: string;
  scheduleId: string;
  targetEntity: string;
  targetKey: string;
  account: string;
  site: string;
  operation: string;
  params: Record<string, unknown>;
  intervalMs: number;
  nextDueAt: string | null;
  backoffMs: number;
  consecutiveFailures: number;
  inFlightRunId: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  paused: boolean;
  updatedAt: string;
}

export interface PatchAppSnapshot {
  instance: PatchAppInstance;
  revision: number;
  changed: boolean;
  revisions: PatchAppRevision[];
  items: PatchAppEntityRecord[];
  history: PatchAppHistoryEntry[];
  jobs: PatchAppJobState[];
}

export interface PatchAppOwnerContext {
  ownerPrincipal: string;
  profileId: string;
  account?: string;
}

export function isSafeSourceUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function containsSecretKey(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsSecretKey(item, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) return key;
    const hit = containsSecretKey(entry, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasWildcard(value: string): boolean {
  return value.includes("*") || value.trim().toLowerCase() === "all";
}

function validateOperation(op: unknown, idx: number, errors: string[]): void {
  if (!isPlainObject(op)) {
    errors.push(`permissions.operations[${idx}] must be an object`);
    return;
  }
  const site = typeof op.site === "string" ? op.site.trim() : "";
  const operation = typeof op.operation === "string" ? op.operation.trim() : "";
  if (!site || hasWildcard(site))
    errors.push(`permissions.operations[${idx}].site must be an explicit non-wildcard site`);
  if (!operation || hasWildcard(operation))
    errors.push(`permissions.operations[${idx}].operation must be an explicit non-wildcard op`);
  if (op.effect !== "read")
    errors.push(`permissions.operations[${idx}].effect must be "read" (remote writes refused)`);
}

function validateScheduleParams(params: unknown, idx: number, errors: string[]): void {
  if (params === undefined) return;
  if (!isPlainObject(params)) {
    errors.push(`permissions.schedules[${idx}].params must be an object`);
    return;
  }
  const secretKey = containsSecretKey(params);
  if (secretKey) {
    errors.push(
      `permissions.schedules[${idx}].params contains forbidden secret key "${secretKey}"`,
    );
  }
}

function validateSchedule(
  sched: unknown,
  idx: number,
  entities: Set<string>,
  opKeys: Set<string>,
  errors: string[],
): void {
  if (!isPlainObject(sched)) {
    errors.push(`permissions.schedules[${idx}] must be an object`);
    return;
  }
  const scheduleId = typeof sched.scheduleId === "string" ? sched.scheduleId.trim() : "";
  if (!IDENTIFIER_PATTERN.test(scheduleId))
    errors.push(`permissions.schedules[${idx}].scheduleId is invalid`);
  const intervalMs = sched.intervalMs;
  if (
    typeof intervalMs !== "number" ||
    !Number.isFinite(intervalMs) ||
    intervalMs < PATCH_APP_MIN_INTERVAL_MS
  )
    errors.push(`permissions.schedules[${idx}].intervalMs must be >= ${PATCH_APP_MIN_INTERVAL_MS}`);
  const targetEntity = typeof sched.targetEntity === "string" ? sched.targetEntity.trim() : "";
  if (!entities.has(targetEntity))
    errors.push(`permissions.schedules[${idx}].targetEntity must be declared in entities`);
  const site = typeof sched.site === "string" ? sched.site.trim() : "";
  const operation = typeof sched.operation === "string" ? sched.operation.trim() : "";
  if (!opKeys.has(`${site}:${operation}`))
    errors.push(
      `permissions.schedules[${idx}] references unpermitted operation ${site}:${operation}`,
    );
  validateScheduleParams(sched.params, idx, errors);
}

function validateDefaultFieldStep(
  step: Record<string, unknown>,
  prefix: string,
  errors: string[],
): void {
  if (typeof step.field !== "string" || !IDENTIFIER_PATTERN.test(step.field))
    errors.push(`${prefix}.field is invalid`);
  const secretKey = containsSecretKey({ [String(step.field)]: step.defaultValue });
  if (secretKey) errors.push(`${prefix} contains forbidden secret key "${secretKey}"`);
  if (typeof step.defaultValue === "string" && CODE_PATTERN.test(step.defaultValue))
    errors.push(`${prefix}.defaultValue contains disallowed executable pattern`);
}

function checkIdField(value: unknown, label: string, errors: string[]): void {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value))
    errors.push(`${label} is invalid`);
}

function validateMigrationStep(step: unknown, prefix: string, errors: string[]): void {
  if (!isPlainObject(step)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  checkIdField(
    typeof step.entity === "string" ? step.entity.trim() : "",
    `${prefix}.entity`,
    errors,
  );
  if (step.kind === "addField" || step.kind === "setDefault")
    return validateDefaultFieldStep(step, prefix, errors);
  if (step.kind === "renameField") {
    checkIdField(step.from, `${prefix}.from`, errors);
    checkIdField(step.to, `${prefix}.to`, errors);
    return;
  }
  if (step.kind === "removeField") return checkIdField(step.field, `${prefix}.field`, errors);
  errors.push(
    `${prefix}.kind "${String(step.kind)}" is not a permitted declarative migration step`,
  );
}

function trimmedStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function validateBoundedString(val: string, maxLen: number, label: string, errors: string[]): void {
  if (!val || val.length > maxLen)
    errors.push(`${label} must be a non-empty string (<= ${maxLen} chars)`);
}

function validateEntryPath(entry: string, errors: string[]): void {
  if (!entry || entry.includes("..") || entry.startsWith("/") || entry.includes("\\")) {
    errors.push("entry must be a relative path inside the patch directory");
  }
}

function validateManifestHeader(
  raw: Record<string, unknown>,
  errors: string[],
): {
  appId: string;
  slug: string;
  name: string;
  version: string;
  entry: string;
} {
  const appId = trimmedStr(raw.appId);
  const slug = trimmedStr(raw.slug);
  const name = trimmedStr(raw.name);
  const version = trimmedStr(raw.version);
  const entry = trimmedStr(raw.entry, "index.html");
  if (raw.manifestVersion !== PATCH_APP_MANIFEST_VERSION)
    errors.push(`manifestVersion must be ${PATCH_APP_MANIFEST_VERSION}`);
  if (!APP_ID_PATTERN.test(appId)) errors.push("appId must be 1-64 lowercase id chars");
  if (!SLUG_PATTERN.test(slug)) errors.push("slug must match patch slug rules");
  validateBoundedString(name, 120, "name", errors);
  validateBoundedString(version, 40, "version", errors);
  if (
    typeof raw.schemaVersion !== "number" ||
    !Number.isInteger(raw.schemaVersion) ||
    raw.schemaVersion < 1
  ) {
    errors.push("schemaVersion must be a positive integer");
  }
  validateEntryPath(entry, errors);
  return { appId, slug, name, version, entry };
}

function validateIdentifierList(list: unknown[], label: string, errors: string[]): string[] {
  if (!list.length) errors.push(`${label} must declare at least one entry`);
  const valid: string[] = [];
  for (const [i, item] of list.entries()) {
    if (typeof item !== "string" || !IDENTIFIER_PATTERN.test(item.trim()) || hasWildcard(item))
      errors.push(`${label}[${i}] must be an explicit non-wildcard identifier`);
    else valid.push(item.trim());
  }
  return valid;
}

function validateMigrations(migrations: unknown, errors: string[]): void {
  if (migrations === undefined) return;
  if (!Array.isArray(migrations)) {
    errors.push("migrations must be an array");
    return;
  }
  for (const [i, mig] of migrations.entries()) {
    if (!isPlainObject(mig)) {
      errors.push(`migrations[${i}] must be an object`);
      continue;
    }
    const validRange =
      typeof mig.fromVersion === "number" &&
      typeof mig.toVersion === "number" &&
      Number.isInteger(mig.fromVersion) &&
      Number.isInteger(mig.toVersion) &&
      mig.toVersion > mig.fromVersion;
    if (!validRange)
      errors.push(`migrations[${i}] must specify increasing integer fromVersion -> toVersion`);
    if (!Array.isArray(mig.steps)) errors.push(`migrations[${i}].steps must be an array`);
    else
      for (const [j, step] of mig.steps.entries())
        validateMigrationStep(step, `migrations[${i}].steps[${j}]`, errors);
  }
}

function validatePermissionsBlock(
  perms: Record<string, unknown>,
  errors: string[],
): PatchAppManifest["permissions"] {
  const operations = Array.isArray(perms.operations) ? perms.operations : [];
  const accounts = validateIdentifierList(
    Array.isArray(perms.accounts) ? perms.accounts : [],
    "permissions.accounts",
    errors,
  );
  const entities = validateIdentifierList(
    Array.isArray(perms.entities) ? perms.entities : [],
    "permissions.entities",
    errors,
  );
  const schedules = Array.isArray(perms.schedules) ? perms.schedules : [];
  const opKeys = new Set<string>();
  for (const [i, op] of operations.entries()) {
    validateOperation(op, i, errors);
    if (isPlainObject(op) && typeof op.site === "string" && typeof op.operation === "string")
      opKeys.add(`${op.site.trim()}:${op.operation.trim()}`);
  }
  const entitySet = new Set(entities);
  for (const [i, sched] of schedules.entries())
    validateSchedule(sched, i, entitySet, opKeys, errors);
  return {
    operations: operations.map((op) => ({
      site: (op as PatchAppOperationPermission).site.trim(),
      operation: (op as PatchAppOperationPermission).operation.trim(),
      effect: "read" as const,
    })),
    accounts,
    entities: [...entitySet],
    schedules: schedules.map((s) => {
      const sched = s as PatchAppSchedule;
      return {
        scheduleId: sched.scheduleId.trim(),
        intervalMs: sched.intervalMs,
        targetEntity: sched.targetEntity.trim(),
        site: sched.site.trim(),
        operation: sched.operation.trim(),
        ...(sched.params ? { params: sched.params } : {}),
      };
    }),
  };
}

export function validatePatchAppManifest(
  raw: unknown,
): { ok: true; manifest: PatchAppManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ["manifest must be a JSON object"] };
  const header = validateManifestHeader(raw, errors);
  if (!isPlainObject(raw.permissions))
    return { ok: false, errors: [...errors, "permissions must be an object"] };
  const permissions = validatePermissionsBlock(raw.permissions, errors);
  validateMigrations(raw.migrations, errors);
  const secretHit = containsSecretKey(raw);
  if (secretHit) errors.push(`manifest contains forbidden secret field "${secretHit}"`);
  if (errors.length > 0) return { ok: false, errors };
  const desc = trimmedStr(raw.description) || undefined;
  return {
    ok: true,
    manifest: {
      manifestVersion: PATCH_APP_MANIFEST_VERSION,
      ...header,
      ...(desc ? { description: desc } : {}),
      schemaVersion: raw.schemaVersion as number,
      permissions,
      ...(Array.isArray(raw.migrations)
        ? { migrations: raw.migrations as PatchAppSchemaMigration[] }
        : {}),
    },
  };
}
