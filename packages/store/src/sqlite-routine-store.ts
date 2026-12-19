import type Database from "better-sqlite3";
import type { ChatId } from "@graft/domain";
import type {
  ClaimRoutineSlotsInput,
  RoutineRecord,
  RoutineOwnerScope,
  RoutineRunPatch,
  RoutineRunRecord,
} from "@graft/domain";
import {
  mayAdvance,
  toRoutine,
  toRoutineRun,
  type RoutineRow,
  type RoutineRunRow,
} from "./sqlite-routine-projection.js";

import { SqliteWatcherHistoryStore } from "./sqlite-watcher-history-store.js";

function ownerWhere(owner: RoutineOwnerScope | undefined): { sql: string; args: string[] } {
  if (!owner) return { sql: "", args: [] };
  const legacy = owner.legacyOrigin
    ? " OR (owner_principal IS NULL AND EXISTS (SELECT 1 FROM chats WHERE chats.chat_id = routines.chat_id AND chats.origin = ?))"
    : "";
  return {
    sql:
      " AND (owner_principal = ?" +
      legacy +
      ")" +
      (owner.browserId ? " AND required_browser_instance_id = ?" : ""),
    args: [
      owner.principal,
      ...(owner.legacyOrigin ? [owner.legacyOrigin] : []),
      ...(owner.browserId ? [owner.browserId] : []),
    ],
  };
}

export class SqliteRoutineStore {
  private readonly watcherHistory: SqliteWatcherHistoryStore;

  constructor(private readonly database: Database.Database) {
    this.watcherHistory = new SqliteWatcherHistoryStore(database);
  }

  createRoutine(record: RoutineRecord): RoutineRecord {
    this.database
      .prepare(
        `INSERT INTO routines
         (routine_id, chat_id, owner_principal, title, instruction, check_code, check_shell, sites_json, listen_json, schedule_json, next_due_at,
          required_browser_instance_id, webhook_json, webhook_only, effect, enabled, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.routineId,
        record.chatId,
        record.ownerPrincipal ?? null,
        record.title,
        record.instruction,
        record.check ?? null,
        record.checkShell ?? null,
        JSON.stringify(record.sites ?? []),
        record.listen ? JSON.stringify(record.listen) : null,
        JSON.stringify(record.schedule),
        record.nextDueAt,
        record.requiredBrowserInstanceId ?? null,
        record.webhook ? JSON.stringify(record.webhook) : null,
        record.webhookOnly ? 1 : 0,
        record.effect ?? "write",
        record.enabled ? 1 : 0,
        record.revision,
        record.createdAt,
        record.updatedAt,
      );
    const saved = this.getRoutine(record.routineId);
    if (!saved) throw new Error("Routine was not persisted.");
    return saved;
  }

  getRoutine(routineId: string, owner?: RoutineOwnerScope): RoutineRecord | undefined {
    const scope = ownerWhere(owner);
    const row = this.database
      .prepare("SELECT * FROM routines WHERE routine_id = ?" + scope.sql)
      .get(routineId, ...scope.args) as RoutineRow | undefined;
    return row ? toRoutine(row) : undefined;
  }

  listRoutines(chatId?: ChatId, owner?: RoutineOwnerScope): readonly RoutineRecord[] {
    const scope = ownerWhere(owner);
    const rows = this.database
      .prepare(
        "SELECT * FROM routines WHERE deleted_at IS NULL" +
          (chatId ? " AND chat_id = ?" : "") +
          scope.sql +
          " ORDER BY created_at",
      )
      .all(...(chatId ? [chatId] : []), ...scope.args) as RoutineRow[];
    return rows.map(toRoutine);
  }

  listDueRoutines(now: string): readonly RoutineRecord[] {
    const rows = this.database
      .prepare(
        "SELECT * FROM routines WHERE enabled = 1 AND deleted_at IS NULL AND next_due_at <= ? ORDER BY next_due_at",
      )
      .all(now) as RoutineRow[];
    return rows.map(toRoutine);
  }

  updateRoutine(
    routineId: string,
    expectedRevision: number,
    patch: Pick<
      RoutineRecord,
      | "title"
      | "instruction"
      | "check"
      | "checkShell"
      | "sites"
      | "listen"
      | "schedule"
      | "nextDueAt"
      | "requiredBrowserInstanceId"
      | "webhook"
      | "webhookOnly"
      | "effect"
      | "enabled"
    >,
    updatedAt: string,
  ): RoutineRecord {
    const result = this.database
      .prepare(
        `UPDATE routines SET title = ?, instruction = ?, check_code = ?, check_shell = ?, sites_json = ?, listen_json = ?, schedule_json = ?, next_due_at = ?,
         required_browser_instance_id = ?, webhook_json = ?, webhook_only = ?, effect = ?, enabled = ?, revision = revision + 1, updated_at = ?
         WHERE routine_id = ? AND revision = ? AND deleted_at IS NULL`,
      )
      .run(
        patch.title,
        patch.instruction,
        patch.check ?? null,
        patch.checkShell ?? null,
        JSON.stringify(patch.sites ?? []),
        patch.listen ? JSON.stringify(patch.listen) : null,
        JSON.stringify(patch.schedule),
        patch.nextDueAt,
        patch.requiredBrowserInstanceId ?? null,
        patch.webhook ? JSON.stringify(patch.webhook) : null,
        patch.webhookOnly ? 1 : 0,
        patch.effect ?? "write",
        patch.enabled ? 1 : 0,
        updatedAt,
        routineId,
        expectedRevision,
      );
    if (result.changes !== 1)
      throw new Error("Routine revision changed; reload before updating it.");
    const saved = this.getRoutine(routineId);
    if (!saved) throw new Error("Routine was not persisted.");
    return saved;
  }

  deleteRoutine(routineId: string, expectedRevision: number, deletedAt: string): RoutineRecord {
    const result = this.database
      .prepare(
        `UPDATE routines SET deleted_at = ?, enabled = 0, next_due_at = NULL,
         revision = revision + 1, updated_at = ?
         WHERE routine_id = ? AND revision = ? AND deleted_at IS NULL`,
      )
      .run(deletedAt, deletedAt, routineId, expectedRevision);
    if (result.changes !== 1)
      throw new Error("Routine revision changed or the routine was deleted.");
    const saved = this.getRoutine(routineId);
    if (!saved) throw new Error("Routine was not persisted.");
    return saved;
  }

  claimDueRoutineSlots(input: ClaimRoutineSlotsInput): readonly RoutineRunRecord[] {
    return this.database.transaction(() => {
      const routine = this.getRoutine(input.routineId);
      if (
        !routine?.enabled ||
        routine.revision !== input.expectedRevision ||
        routine.nextDueAt !== input.expectedNextDueAt ||
        !routine.nextDueAt ||
        routine.nextDueAt > input.now ||
        !input.slots.length
      )
        return [];
      const active = this.database
        .prepare(
          `SELECT 1 FROM routine_runs WHERE routine_id = ?
           AND state IN ('due', 'pending', 'accepted', 'running') LIMIT 1`,
        )
        .get(input.routineId);
      const states = active
        ? input.slots.map(() => "coalesced" as const)
        : input.slots.map((_, index) =>
            index === input.slots.length - 1 && !input.slots[index]?.missedReason
              ? ("due" as const)
              : ("skipped" as const),
          );
      const insert = this.database.prepare(
        `INSERT OR IGNORE INTO routine_runs
         (run_id, routine_id, chat_id, scheduled_slot, manual, state, created_at, updated_at,
          completed_at, last_error)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      );
      input.slots.forEach((slot, index) => {
        const reason = slot.missedReason;
        const result = insert.run(
          slot.runId,
          input.routineId,
          routine.chatId,
          slot.scheduledSlot,
          reason ? "skipped" : states[index],
          input.now,
          input.now,
          reason ? input.now : null,
          reason ?? null,
        );
        if (result.changes && reason) this.recordMissedSlot(routine, slot.scheduledSlot, reason);
      });
      this.database
        .prepare(
          `UPDATE routines SET next_due_at = ?, updated_at = ?
           WHERE routine_id = ? AND revision = ?`,
        )
        .run(input.nextDueAt, input.now, input.routineId, input.expectedRevision);
      return input.slots
        .map(({ runId }) => this.getRoutineRun(runId))
        .filter((run): run is RoutineRunRecord => !!run);
    })();
  }

  private recordMissedSlot(routine: RoutineRecord, slot: string, reason: string): void {
    const ts = Date.parse(slot);
    if (!Number.isFinite(ts)) return; // Manual runs do not have a calendar slot.
    this.watcherHistory.recordPoint({
      watcherId: routine.routineId,
      watcherName: routine.title,
      site: routine.sites?.[0] ?? null,
      field: "value",
      ts,
      value: null,
      outcome: "missed",
      error: reason,
    });
  }

  createManualRoutineRun(input: {
    runId: string;
    routineId: string;
    scheduledSlot: string;
    now: string;
  }): RoutineRunRecord {
    return this.database.transaction(() => {
      const routine = this.getRoutine(input.routineId);
      if (!routine || !routine.enabled || routine.deletedAt)
        throw new Error("Routine does not exist or is disabled.");
      const active = this.database
        .prepare(
          `SELECT 1 FROM routine_runs WHERE routine_id = ?
           AND state IN ('due', 'pending', 'accepted', 'running') LIMIT 1`,
        )
        .get(input.routineId);
      this.database
        .prepare(
          `INSERT INTO routine_runs
           (run_id, routine_id, chat_id, scheduled_slot, manual, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          input.runId,
          input.routineId,
          routine.chatId,
          input.scheduledSlot,
          active ? "coalesced" : "due",
          input.now,
          input.now,
        );
      const saved = this.getRoutineRun(input.runId);
      if (!saved) throw new Error("Manual routine run was not persisted.");
      return saved;
    })();
  }

  getRoutineRun(runId: string): RoutineRunRecord | undefined {
    const row = this.database.prepare("SELECT * FROM routine_runs WHERE run_id = ?").get(runId) as
      RoutineRunRow | undefined;
    return row ? toRoutineRun(row) : undefined;
  }

  listDueRoutineRuns(limit: number): readonly RoutineRunRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM routine_runs WHERE state = 'due' ORDER BY created_at LIMIT ?")
      .all(limit) as RoutineRunRow[];
    return rows.map(toRoutineRun);
  }

  listOpenRoutineRuns(): readonly RoutineRunRecord[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM routine_runs WHERE state IN ('due', 'pending', 'accepted', 'running')
         ORDER BY created_at`,
      )
      .all() as RoutineRunRow[];
    return rows.map(toRoutineRun);
  }

  listRoutineRuns(routineId: string, limit: number): readonly RoutineRunRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(routineId, limit) as RoutineRunRow[];
    return rows.map(toRoutineRun);
  }

  updateRoutineRun(runId: string, patch: RoutineRunPatch, updatedAt: string): RoutineRunRecord {
    return this.database.transaction(() => this.writeRoutineRun(runId, patch, updatedAt))();
  }

  private writeRoutineRun(
    runId: string,
    patch: RoutineRunPatch,
    updatedAt: string,
  ): RoutineRunRecord {
    const current = this.getRoutineRun(runId);
    if (!current) throw new Error("Routine run does not exist.");
    const state =
      patch.state && mayAdvance(current.state, patch.state) ? patch.state : current.state;
    const delivery =
      patch.webhookDelivery === undefined ? current.webhookDelivery : patch.webhookDelivery;
    this.database
      .prepare(
        `UPDATE routine_runs SET state = ?, pi_entry_id = ?, accepted_turn_id = ?,
         completed_at = ?, last_error = ?, webhook_delivery_json = ?, updated_at = ? WHERE run_id = ?`,
      )
      .run(
        state,
        patch.piEntryId === undefined ? current.piEntryId : patch.piEntryId,
        patch.acceptedTurnId === undefined ? current.acceptedTurnId : patch.acceptedTurnId,
        patch.completedAt === undefined ? current.completedAt : patch.completedAt,
        patch.lastError === undefined ? current.lastError : patch.lastError,
        delivery ? JSON.stringify(delivery) : null,
        updatedAt,
        runId,
      );
    const saved = this.getRoutineRun(runId);
    if (!saved) throw new Error("Routine run update disappeared.");
    this.recordMissIfNeeded(current, saved, patch.lastError);
    return saved;
  }
  private recordMissIfNeeded(
    current: RoutineRunRecord,
    saved: RoutineRunRecord,
    error: RoutineRunPatch["lastError"],
  ): void {
    if (current.state !== "due" || current.manual) return;
    const missed = missedRunReason(saved.state, error);
    if (!missed) return;
    const routine = this.getRoutine(current.routineId);
    if (routine) this.recordMissedSlot(routine, current.scheduledSlot, missed);
  }
}

function missedRunReason(
  state: RoutineRunRecord["state"],
  error: RoutineRunPatch["lastError"],
): string | undefined {
  if (state === "skipped" && error?.startsWith("MISSED_SLOT:")) return error;
  if (state === "unavailable" && error === "REQUIRED_BROWSER_INSTANCE_UNAVAILABLE")
    return "MISSED_SLOT: required browser offline";
  return undefined;
}
