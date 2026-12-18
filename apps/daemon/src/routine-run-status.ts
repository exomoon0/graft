import { randomUUID } from "node:crypto";
import type { GraftProductStore, RoutineRecord, RoutineRunRecord } from "@graft/domain";
import { watcherReceiptStatus, type ExecutionReceiptStatus } from "@graft/protocol";

export type RunStatusStore = Pick<
  GraftProductStore,
  "listRoutines" | "getRoutine" | "listRoutineRuns" | "createManualRoutineRun"
>;

export interface LastRun {
  state: RoutineRunRecord["state"];
  at: string;
  receiptStatus: ExecutionReceiptStatus;
  error?: string;
}

const FAILED = new Set(["failed", "uncertain", "unavailable"]);

/** The newest run of a routine, for `graft automation list`. */
export function lastRunOf(
  store: Pick<RunStatusStore, "listRoutineRuns">,
  routineId: string,
): LastRun | undefined {
  const run = store.listRoutineRuns(routineId, 1)[0];
  if (!run) return undefined;
  const last: LastRun = {
    state: run.state,
    at: run.completedAt ?? run.updatedAt,
    receiptStatus: watcherReceiptStatus(run.state),
  };
  if (run.lastError) last.error = run.lastError;
  return last;
}

/** Live routines whose newest run failed: what `graft attention` shows next to hand-offs. */
export interface FailingRoutine {
  routineId: string;
  title: string;
  lastRun: LastRun;
}

export function failingRoutines(
  store: Pick<RunStatusStore, "listRoutines" | "listRoutineRuns">,
): FailingRoutine[] {
  return store.listRoutines().flatMap((routine) => {
    if (routine.deletedAt || !routine.enabled) return [];
    const last = lastRunOf(store, routine.routineId);
    if (!last || !FAILED.has(last.state)) return [];
    return [{ routineId: routine.routineId, title: routine.title, lastRun: last }];
  });
}

/** `graft automation run <id>`: one run now, picked up by the scheduler's next tick. */
export function runRoutineNow(
  store: RunStatusStore,
  routine: RoutineRecord,
  now = new Date(),
): { routineId: string; runId: string; state: RoutineRunRecord["state"]; queuedAt: string } {
  if (routine.deletedAt) throw new Error(`No routine ${routine.routineId}`);
  const at = now.toISOString();
  const run = store.createManualRoutineRun({
    runId: randomUUID(),
    routineId: routine.routineId,
    scheduledSlot: at,
    now: at,
  });
  return { routineId: routine.routineId, runId: run.runId, state: run.state, queuedAt: at };
}
