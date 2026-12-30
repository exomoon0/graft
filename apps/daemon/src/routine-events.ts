import type { RoutineRecord } from "@graft/domain";
import {
  appendEventLog,
  readEventLog,
  recordUnknownGap,
  type AppendEventLogResult,
  type GraftEventKind,
  type GraftEventRecord,
  type GraftEventSource,
  type UnknownGapInput,
} from "@graft/location";
import { scrubSecrets } from "@graft/protocol";
import { isLive } from "./routine-listen.js";

type FiredRoutine = Pick<
  RoutineRecord,
  "routineId" | "title" | "sites" | "webhook" | "listen" | "check"
>;

/** What fired: a response listener, a webhook routine, or a plain watcher check. */
export function routineEventKind(routine: FiredRoutine): GraftEventKind {
  if (isLive(routine) || routine.listen?.type === "notification") return "listener";
  return routine.webhook?.url ? "webhook" : "watcher";
}

/** Explicit provenance: live listeners and notifications are direct events; scheduled checks are polled diffs. */
export function routineEventSource(routine: FiredRoutine): GraftEventSource {
  return isLive(routine) || routine.listen?.type === "notification"
    ? "direct_event"
    : "polled_diff";
}

/** Record a passed check for `graft mcp` subscribers, scrubbed before it touches disk. */
export function recordRoutineEvent(
  dataDirectory: string,
  routine: FiredRoutine &
    Partial<Pick<RoutineRecord, "ownerPrincipal" | "requiredBrowserInstanceId">>,
  value: unknown,
  now: () => Date = () => new Date(),
  meta?: { eventId?: string; idempotencyKey?: string; source?: GraftEventSource },
): Promise<GraftEventRecord> {
  const eventId = meta?.eventId ?? meta?.idempotencyKey;
  return appendEventLog(dataDirectory, {
    kind: routineEventKind(routine),
    source: meta?.source ?? routineEventSource(routine),
    ...optionalMetaFields(eventId, meta?.idempotencyKey),
    ...routineScopeFields(routine),
    routineId: routine.routineId,
    site: routine.sites?.[0] ?? "",
    title: scrubSecrets(routine.title),
    value: scrubSecrets(value),
    firedAt: now().toISOString(),
  });
}

function optionalMetaFields(
  eventId?: string,
  idempotencyKey?: string,
): Partial<Pick<GraftEventRecord, "eventId" | "idempotencyKey">> {
  return {
    ...(eventId ? { eventId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

function routineScopeFields(
  routine: Partial<Pick<RoutineRecord, "ownerPrincipal" | "requiredBrowserInstanceId">>,
): Partial<Pick<GraftEventRecord, "ownerPrincipal" | "browserId">> {
  return {
    ...(routine.ownerPrincipal ? { ownerPrincipal: routine.ownerPrincipal } : {}),
    ...(routine.requiredBrowserInstanceId ? { browserId: routine.requiredBrowserInstanceId } : {}),
  };
}

/** Record an explicit unobserved interval (restart, pause, outage, pruned window). */
export function recordWatcherGapEvent(
  dataDirectory: string,
  input: UnknownGapInput,
): Promise<AppendEventLogResult> {
  return recordUnknownGap(dataDirectory, input);
}

/** The viewer calls this only after a durable auth handback and exact-target verification. */
export async function recordAuthHandback(
  directory: string,
  event: { requestId: string; browser: string; hostname?: string },
  owner?: { routineId?: string; ownerPrincipal: string },
): Promise<GraftEventRecord> {
  // The same verified request can be reopened after a daemon restart. Use only the matching
  // persisted request on this browser to recover its audience, never a viewer-supplied label.
  const request = owner
    ? undefined
    : (await readEventLog(directory))
        .reverse()
        .find(
          (record) =>
            record.kind === "handoff" &&
            record.browserId === event.browser &&
            (record.value as { id?: unknown } | null)?.id === event.requestId,
        );
  const audience = owner ?? request;
  return appendEventLog(directory, {
    kind: "handoff-completed",
    source: "direct_event",
    eventId: `handoff-completed:${event.requestId}`,
    routineId: audience?.routineId ?? "",
    ...(audience?.ownerPrincipal ? { ownerPrincipal: audience.ownerPrincipal } : {}),
    browserId: event.browser,
    site: event.hostname ?? "",
    title: "Sign-in handoff completed",
    value: { requestId: event.requestId, status: "verified-signed-in" },
    firedAt: new Date().toISOString(),
  });
}
