import type { RoutineRecord } from "@graft/domain";
import { appendEventLogResult, type GraftEventRecord } from "@graft/location";
import { scrubSecrets } from "@graft/protocol";

// Web notifications as events: the extension hooks a page's `new Notification()` and
// `registration.showNotification()` and passes each one here the moment it is shown. Nothing
// polls and no model runs: the event is appended to the event log (`graft events --stream`, MCP
// `graft/notification.received`) and routines with `listen: {type: "notification"}` wake at once.
// The text is page data: it is scrubbed, capped and never treated as instructions.

export interface WebNotification {
  origin: string;
  url: string;
  title: string;
  body: string;
  tag: string;
  /** "page" for new Notification(), "worker" for registration.showNotification(). */
  via: "page" | "worker";
  shownAt: string;
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** The notification from untrusted extension data, or undefined when it has no origin or text. */
export function readWebNotification(
  data: Record<string, unknown>,
  now: () => Date = () => new Date(),
): WebNotification | undefined {
  let origin = "";
  try {
    const parsed = new URL(text(data.url, 2048));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") origin = parsed.origin;
  } catch {
    return undefined;
  }
  const title = text(data.title, 300);
  const body = text(data.body, 2000);
  if (!origin || (!title && !body)) return undefined;
  return {
    origin,
    url: text(data.url, 2048),
    title,
    body,
    tag: text(data.tag, 200),
    via: data.via === "worker" ? "worker" : "page",
    shownAt: now().toISOString(),
  };
}

/** A notification routine: `listen.type` is "notification"; `listen.url` is "*" or part of the page URL. */
export function isNotificationRoutine(routine: Pick<RoutineRecord, "listen">): boolean {
  return routine.listen?.type === "notification";
}

export function notificationMatches(
  routine: Pick<RoutineRecord, "listen" | "enabled" | "deletedAt">,
  notification: Pick<WebNotification, "url" | "origin">,
): boolean {
  if (!routine.enabled || routine.deletedAt || !isNotificationRoutine(routine)) return false;
  const wanted = routine.listen?.url ?? "";
  return (
    wanted === "*" || notification.url.includes(wanted) || notification.origin.includes(wanted)
  );
}

export interface NotificationSinkOptions {
  dataDirectory: string;
  /** Wakes every routine whose filter matches; returns how many woke. */
  wake: (notification: WebNotification) => number;
}

/** Records one notification and wakes matching routines. */
export async function receiveWebNotification(
  options: NotificationSinkOptions,
  data: Record<string, unknown>,
): Promise<{ recorded: boolean; woke: number; cursor?: number; deduplicated?: boolean }> {
  const notification = readWebNotification(data);
  if (!notification) return { recorded: false, woke: 0 };
  const explicitId =
    typeof data.eventId === "string" && data.eventId.trim()
      ? data.eventId.trim()
      : typeof data.id === "string" && data.id.trim()
        ? data.id.trim()
        : undefined;
  const eventId =
    explicitId ??
    `notification:${notification.origin}:${notification.tag || notification.title}:${notification.shownAt}`;
  const { record, deduplicated } = await appendEventLogResult(options.dataDirectory, {
    kind: "notification",
    source: "direct_event",
    eventId,
    routineId: "",
    site: new URL(notification.origin).hostname,
    title: scrubSecrets(notification.title),
    value: scrubSecrets(notification),
    firedAt: notification.shownAt,
  });
  const woke = deduplicated ? 0 : options.wake(notification);
  const typed: GraftEventRecord = record;
  return {
    recorded: !deduplicated,
    woke,
    cursor: typed.cursor,
    ...(deduplicated ? { deduplicated: true } : {}),
  };
}

let sink: ((data: Record<string, unknown>) => Promise<unknown>) | undefined;

/** Set by the production runtime; companion requests of kind "notification" go here. */
export function setNotificationSink(next: typeof sink): void {
  sink = next;
}

export function deliverNotification(data: Record<string, unknown>): Promise<unknown> {
  if (!sink) throw new Error("Notification events are not ready");
  return sink(data);
}

/** Web notifications from the extension go to the event log and wake matching routines. */
export function installNotificationEvents(
  dataDirectory: string,
  routines: { notify(notification: WebNotification): number },
): void {
  setNotificationSink((data) =>
    receiveWebNotification({ dataDirectory, wake: (item) => routines.notify(item) }, data),
  );
}
