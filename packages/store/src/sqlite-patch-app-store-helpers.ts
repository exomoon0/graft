import type Database from "better-sqlite3";
import type { PatchAppHistoryOutcome, PatchAppSchemaMigration } from "@graft/domain";
import { applyMigrationsToRowValue, computeChangeDelta } from "./patch-app-migrations.js";
import { parseJson } from "./patch-app-schema.js";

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

export function commitOkRefresh(
  db: Database.Database,
  input: RecordRefreshInput,
  lastGood: unknown,
  safeSource: string | null,
  now: string,
  nextRev: number,
  clock: () => number,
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
      new Date(clock() + (input.intervalMs ?? 60_000)).toISOString(),
      now,
      now,
      input.scheduleId,
      input.key,
    );
  }
}

export function commitErrorRefresh(
  db: Database.Database,
  input: RecordRefreshInput,
  lastGood: unknown,
  safeSource: string | null,
  now: string,
  nextRev: number,
  maxBackoffMs: number,
  clock: () => number,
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
      new Date(clock() + backoffMs).toISOString(),
      errorText,
      now,
      input.scheduleId,
      input.key,
    );
  }
}

export function applyEntityMigrations(
  db: Database.Database,
  plan: PatchAppSchemaMigration[],
  schemaVersion: number,
  now: string,
): void {
  db.transaction(() => {
    if (plan.length > 0) {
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
            applyMigrationsToRowValue(row.entity, parseJson<unknown>(row.value_json, null), plan),
          ),
          JSON.stringify(
            applyMigrationsToRowValue(
              row.entity,
              parseJson<unknown>(row.last_good_value_json, null),
              plan,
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
      String(schemaVersion),
    );
  })();
}
