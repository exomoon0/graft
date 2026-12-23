/** One line per watcher for `graft watchers list`, with its last run and error. */
export function routineLine(value: unknown): string {
  const routine = value as {
    routineId?: string;
    title?: string;
    warning?: string;
    enabled?: boolean;
    nextDueAt?: string | null;
    chatId?: string;
    deleted?: boolean;
    runId?: string;
    queuedAt?: string;
    lastRun?: { state?: string; at?: string; error?: string };
  };
  if (routine.deleted) return `Deleted ${routine.routineId}`;
  if (routine.runId && routine.queuedAt)
    return `Queued ${routine.routineId}: run ${routine.runId} (${routine.queuedAt})`;
  const state = routine.enabled === false ? "paused" : "active";
  const parts = [routine.warning].filter(Boolean);
  if (routine.nextDueAt) parts.push(`next ${routine.nextDueAt}`);
  if (routine.lastRun)
    parts.push(
      `last ${routine.lastRun.state ?? "?"} ${routine.lastRun.at ?? ""}${routine.lastRun.error ? `: ${routine.lastRun.error.slice(0, 160)}` : ""}`,
    );
  const tail = parts.length ? `  (${parts.join(" · ")})` : "";
  return `${routine.routineId}  ${state}  ${routine.title ?? ""}${tail}`;
}

export interface FailingRoutine {
  routineId: string;
  title: string;
  lastRun: { state: string; at: string; error?: string };
}

/** `graft attention` lines for watchers whose last run failed. */
export function failingLine(routine: FailingRoutine): string {
  const error = routine.lastRun.error ? `: ${routine.lastRun.error.slice(0, 160)}` : "";
  return `${routine.routineId} · watcher "${routine.title}" ${routine.lastRun.state}${error} · ${routine.lastRun.at} · graft watchers run ${routine.routineId}`;
}
