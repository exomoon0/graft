import type {
  PatchAppMigrationStep,
  PatchAppSchemaMigration,
} from "@graft/domain";

/**
 * Extracts a numeric scalar from a reading value for simple change-delta tracking.
 * Handles plain numbers and objects with a numeric `value`, `price`, or `count` field.
 */
export function extractNumericValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of ["value", "price", "count", "amount", "score"]) {
      const candidate = record[key];
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
  }
  return null;
}

export function computeChangeDelta(previous: unknown, next: unknown): number | null {
  const prevNum = extractNumericValue(previous);
  const nextNum = extractNumericValue(next);
  if (prevNum === null || nextNum === null) return null;
  const delta = nextNum - prevNum;
  return Number.isFinite(delta) ? Number(delta.toFixed(6)) : null;
}

export function planSchemaMigrations(
  fromVersion: number,
  toVersion: number,
  migrations: PatchAppSchemaMigration[] | undefined,
): { ok: true; plan: PatchAppSchemaMigration[] } | { ok: false; error: string } {
  if (toVersion <= fromVersion) return { ok: true, plan: [] };
  const list = [...(migrations ?? [])].sort((a, b) => a.fromVersion - b.fromVersion);
  const plan: PatchAppSchemaMigration[] = [];
  let cursor = fromVersion;
  while (cursor < toVersion) {
    const next = list.find((m) => m.fromVersion === cursor && m.toVersion <= toVersion);
    if (!next) {
      return {
        ok: false,
        error: `missing declarative migration path from schemaVersion ${cursor} to ${toVersion}`,
      };
    }
    plan.push(next);
    cursor = next.toVersion;
  }
  return { ok: true, plan };
}

export function applyMigrationStepToValue(
  value: unknown,
  step: PatchAppMigrationStep,
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const clone: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  switch (step.kind) {
    case "addField":
      if (!(step.field in clone)) clone[step.field] = step.defaultValue;
      return clone;
    case "setDefault":
      if (clone[step.field] === undefined || clone[step.field] === null)
        clone[step.field] = step.defaultValue;
      return clone;
    case "renameField":
      if (step.from in clone) {
        clone[step.to] = clone[step.from];
        delete clone[step.from];
      }
      return clone;
    case "removeField":
      delete clone[step.field];
      return clone;
  }
}

export function applyMigrationsToRowValue(
  entity: string,
  value: unknown,
  plan: PatchAppSchemaMigration[],
): unknown {
  let current = value;
  for (const migration of plan) {
    for (const step of migration.steps) {
      if (step.entity !== entity) continue;
      current = applyMigrationStepToValue(current, step);
    }
  }
  return current;
}
