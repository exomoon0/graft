import { watch, type FSWatcher } from "node:fs";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import {
  defaultEventSource,
  eventLogPath,
  readEventLogWindow,
  type EventLogWindow,
  type GraftEventKind,
  type GraftEventRecord,
  type GraftEventSource,
} from "@graft/location";
import { scrubSecrets } from "@graft/protocol";
import { TAP_EVENT, TAP_STREAM_INFO, TapStreams, type TapSource } from "./mcp-tap-stream.js";

// MCP Events (io.modelcontextprotocol/events): routine firings, notifications, and universal
// event markers as subscribable streams. A subscriber polls with a cursor, or is pushed
// notifications/events/emitted while connected. Supports typed filters, scoped replay,
// delivery receipts (ack), deduplication, retention truncation gaps, and bounded backpressure.

type Json = Record<string, unknown>;
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const GAP_EVENT = "graft/gap.recorded";
const ALL = "graft/routine.fired";
const DEFAULT_MAX_BUFFER = 256;
const MAX_BUFFER_CAP = 4096;
const SEEN_IDS_CAP = 4096;

const VALID_KINDS = new Set<GraftEventKind>([
  "watcher",
  "listener",
  "webhook",
  "handoff",
  "handoff-completed",
  "notification",
  "unknown_gap",
]);

const STREAMS: { name: string; kind?: GraftEventKind; description: string }[] = [
  { name: ALL, description: "Any routine whose check passed: watcher, listener or webhook." },
  {
    name: "graft/watcher.fired",
    kind: "watcher",
    description: "A scheduled watcher's check passed.",
  },
  {
    name: "graft/listener.fired",
    kind: "listener",
    description: "A response-listener routine heard a matching response.",
  },
  {
    name: "graft/webhook.fired",
    kind: "webhook",
    description: "A routine with a webhook trigger fired (the POST is sent as well).",
  },
  {
    name: "graft/handoff.requested",
    kind: "handoff",
    description:
      "A watcher or execution is waiting on the user (a sign-in, a check): ping them once; it resumes when solved.",
  },
  {
    name: "graft/handoff.completed",
    kind: "handoff-completed",
    description:
      "A human returned an authentication handoff and the exact target verified sign-in.",
  },
  {
    name: "graft/notification.received",
    kind: "notification",
    description:
      "A web page showed a browser notification (mail, chat, alerts) while notification events are on.",
  },
  {
    name: GAP_EVENT,
    kind: "unknown_gap",
    description:
      "An explicit unobserved interval (restart, pause, outage, or retention pruning) recorded instead of implying no change.",
  },
];

const PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    routineId: { type: "string" },
    site: { type: "string" },
    title: { type: "string" },
    value: {},
    firedAt: { type: "string", format: "date-time" },
    cursor: { type: "string" },
  },
  required: ["routineId", "site", "title", "value", "firedAt", "cursor"],
};

export type DropPolicy = "drop_oldest" | "drop_newest";

interface Filter {
  routineId?: string;
  site?: string;
  origin?: string;
  source?: GraftEventSource;
  eventTypes?: GraftEventKind[];
}

export interface EventCaller {
  principal: string;
  session: string;
  browserId?: string;
  /** Only the private local server may receive operator events that have no attributed owner. */
  allowUnowned?: boolean;
}

interface Subscription {
  caller?: EventCaller;
  name: string;
  filter: Filter;
  cursor: number;
  ackedCursor: number;
  ackedCount: number;
  seenIds: Set<string>;
  maxBuffer: number;
  dropPolicy: DropPolicy;
  dropped: number;
  reportedTruncatedTo: number;
}

export interface EventHubOptions {
  dataDirectory: string;
  notify: (method: string, params: Json) => void;
  pollMs?: number;
  caller?: () => EventCaller;
  /** Live frames for the graft/tap family; without one, subscribing to it fails. */
  tap?: TapSource;
  /** Optional default per-subscription buffer limit for backpressure. */
  defaultMaxBuffer?: number;
}

export class EventHub {
  private readonly subscriptions = new Map<string, Subscription>();
  private fileWatcher: FSWatcher | undefined;
  private dirty = false;
  private timer: NodeJS.Timeout | undefined;
  private pushing = false;
  private readonly taps: TapStreams;
  private readonly defaultMaxBuffer: number;

  constructor(private readonly options: EventHubOptions) {
    this.taps = new TapStreams(options.tap, options.notify);
    this.defaultMaxBuffer = clampBuffer(options.defaultMaxBuffer, DEFAULT_MAX_BUFFER);
  }

  list(): Json {
    return {
      events: STREAMS.map((stream) => ({
        name: stream.name,
        description: stream.description,
        payloadSchema: PAYLOAD_SCHEMA,
      })).concat([TAP_STREAM_INFO as never]),
    };
  }

  async subscribe(params: Json): Promise<Json> {
    const caller = this.options.caller?.();
    if (params.name === TAP_EVENT) {
      const subscriptionId = randomUUID();
      await this.taps.subscribe(subscriptionId, params.filter);
      return { subscriptionId, name: TAP_EVENT, cursor: "0" };
    }
    const name = streamName(params.name);
    const filter = readFilter(params.filter);
    const window = await this.readWindow();
    const cursor = params.cursor === undefined ? window.latestCursor : parseCursor(params.cursor);
    const maxBuffer = clampBuffer(params.maxBuffer, this.defaultMaxBuffer);
    const dropPolicy: DropPolicy =
      params.dropPolicy === "drop_newest" ? "drop_newest" : "drop_oldest";
    const subscriptionId = randomUUID();
    if (this.subscriptions.size >= 1024) throw new Error("Too many event subscriptions");
    this.subscriptions.set(subscriptionId, {
      name,
      filter,
      cursor,
      ackedCursor: cursor,
      ackedCount: 0,
      seenIds: new Set(),
      maxBuffer,
      dropPolicy,
      dropped: 0,
      reportedTruncatedTo: 0,
      ...(caller ? { caller } : {}),
    });
    this.startPushing();
    const truncated = window.truncatedBeforeCursor > cursor;
    return {
      subscriptionId,
      name,
      cursor: String(cursor),
      maxBuffer,
      dropPolicy,
      ...(truncated ? { truncated: true, gap: truncationGap(cursor, window) } : {}),
    };
  }

  async unsubscribe(params: Json): Promise<Json> {
    const id = String(params.subscriptionId ?? "");
    if (this.taps.has(id)) return { unsubscribed: await this.taps.end(id) };
    const subscription = this.subscriptions.get(id);
    const caller = this.options.caller?.();
    if (!subscription || !sameEventCaller(subscription.caller, caller))
      return { unsubscribed: false };
    subscription.seenIds.clear();
    const removed = this.subscriptions.delete(id);
    if (!this.subscriptions.size) this.stop();
    return { unsubscribed: removed };
  }

  /** Records an explicit delivery receipt for one subscriber without affecting others. */
  async ack(params: Json): Promise<Json> {
    const subscription = this.subscriptionFor(params);
    if (!subscription) throw new Error("subscriptionId is required for events/ack");
    const ackCursor = parseCursor(params.cursor ?? subscription.cursor);
    if (ackCursor > subscription.cursor) {
      throw new Error(
        `Cannot ack cursor ${ackCursor} ahead of delivered cursor ${subscription.cursor}`,
      );
    }
    if (ackCursor > subscription.ackedCursor) {
      subscription.ackedCursor = ackCursor;
      subscription.ackedCount += 1;
    }
    return {
      acknowledged: true,
      subscriptionId: String(params.subscriptionId),
      ackedCursor: String(subscription.ackedCursor),
      ackedCount: subscription.ackedCount,
    };
  }

  /** By subscription (its cursor advances) or statelessly by stream name and cursor. */
  async poll(params: Json): Promise<Json> {
    const requestedLimit = Math.min(Math.max(Number(params.limit ?? 100) || 100, 1), 1000);
    const subscription = this.subscriptionFor(params);
    const query = subscription ?? this.statelessQuery(params);
    const after = params.cursor === undefined ? query.cursor : parseCursor(params.cursor);
    const window = await this.readWindow();
    const matched = collectMatches(window.records, query, after, Boolean(subscription));
    const bounded = applyBackpressure(matched, query.maxBuffer, query.dropPolicy);
    if (subscription) subscription.dropped += bounded.dropped;
    const page = bounded.items.slice(0, requestedLimit);
    const nextCursor = nextPollCursor(page, after, window.truncatedBeforeCursor, subscription);
    const truncated = window.truncatedBeforeCursor > after;
    if (subscription) advanceSubscription(subscription, page, nextCursor, window, truncated);
    return buildPollResponse({
      query,
      page,
      nextCursor,
      hasMore: bounded.items.length > page.length,
      window,
      after,
      truncated,
      droppedNow: bounded.dropped,
      subscription,
    });
  }

  private statelessQuery(params: Json): Subscription {
    const caller = this.options.caller?.();
    return {
      ...(caller ? { caller } : {}),
      name: streamName(params.name),
      filter: readFilter(params.filter),
      cursor: parseCursor(params.cursor ?? "0"),
      ackedCursor: 0,
      ackedCount: 0,
      seenIds: new Set(),
      maxBuffer: clampBuffer(params.maxBuffer, this.defaultMaxBuffer),
      dropPolicy: readDropPolicy(params.dropPolicy),
      dropped: 0,
      reportedTruncatedTo: 0,
    };
  }

  private subscriptionFor(params: Json): Subscription | undefined {
    if (typeof params.subscriptionId !== "string") return undefined;
    if (this.taps.has(params.subscriptionId)) throw new Error("graft/tap is push-only: no poll");
    const subscription = this.subscriptions.get(params.subscriptionId);
    const caller = this.options.caller?.();
    if (!subscription || !sameEventCaller(subscription.caller, caller))
      throw new Error(`Unknown subscriptionId ${params.subscriptionId}`);
    return subscription;
  }

  /** The client is gone: polling stops and every live tap disarms. */
  async close(): Promise<void> {
    this.stop();
    await this.taps.close();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.fileWatcher?.close();
    this.fileWatcher = undefined;
  }

  private startPushing(): void {
    if (this.timer) return;
    const ms = this.options.pollMs ?? 1000;
    this.timer = setInterval(() => void this.push(), ms);
    this.timer.unref();
    // Watch the directory rather than the inode: event-log compaction atomically replaces the file.
    try {
      const filename = basename(eventLogPath(this.options.dataDirectory));
      this.fileWatcher = watch(
        this.options.dataDirectory,
        { persistent: false },
        (_event, file) => {
          if (file === filename || file === null) void this.push();
        },
      );
      this.fileWatcher.on("error", () => {
        this.fileWatcher?.close();
        this.fileWatcher = undefined;
      });
    } catch {
      // New or unsupported filesystems still deliver on the polling fallback.
    }
  }

  private async push(): Promise<void> {
    if (this.pushing) {
      this.dirty = true;
      return;
    }
    this.pushing = true;
    try {
      const window = await this.readWindow();
      for (const [subscriptionId, subscription] of this.subscriptions) {
        this.pushToSubscription(subscriptionId, subscription, window);
      }
    } finally {
      this.pushing = false;
      if (this.dirty) {
        this.dirty = false;
        void this.push();
      }
    }
  }

  private pushToSubscription(
    subscriptionId: string,
    subscription: Subscription,
    window: EventLogWindow,
  ): void {
    this.maybeNotifyTruncation(subscriptionId, subscription, window);
    const { pending, maxCursor } = collectPushPending(window.records, subscription);
    subscription.cursor = maxCursor;
    if (!pending.length) return;
    const bounded = applyBackpressure(pending, subscription.maxBuffer, subscription.dropPolicy);
    subscription.dropped += bounded.dropped;
    bounded.items.forEach((record, index) => {
      rememberEventId(subscription.seenIds, eventIdOf(record));
      const overflowMeta =
        index === 0 && bounded.dropped > 0
          ? { overflowed: true, dropped: bounded.dropped, dropPolicy: subscription.dropPolicy }
          : {};
      this.options.notify("notifications/events/emitted", {
        subscriptionId,
        ...toEvent(subscription.name, record),
        ...overflowMeta,
      });
    });
  }

  private maybeNotifyTruncation(
    subscriptionId: string,
    subscription: Subscription,
    window: EventLogWindow,
  ): void {
    if (
      window.truncatedBeforeCursor <= subscription.cursor ||
      window.truncatedBeforeCursor <= subscription.reportedTruncatedTo
    )
      return;
    const gap = truncationGap(subscription.cursor, window);
    subscription.reportedTruncatedTo = window.truncatedBeforeCursor;
    this.options.notify("notifications/events/emitted", {
      subscriptionId,
      name: GAP_EVENT,
      cursor: String(window.truncatedBeforeCursor),
      kind: "unknown_gap",
      source: "direct_event",
      gapReason: "pruned",
      truncatedBeforeCursor: window.truncatedBeforeCursor,
      truncated: true,
      gap,
    });
  }

  private readWindow(): Promise<EventLogWindow> {
    return readEventLogWindow(this.options.dataDirectory);
  }
}

/** The next event after `cursor` on a stream; resolves undefined when aborted. */
export async function nextEvent(
  hub: EventHub,
  params: Json,
  signal: AbortSignal,
  pollMs = 250,
): Promise<Json | undefined> {
  let cursor = String(params.cursor ?? "0");
  while (!signal.aborted) {
    const page = await hub.poll({ name: params.name, filter: params.filter, cursor, limit: 1 });
    const [event] = page.events as Json[];
    if (event) return event;
    cursor = String(page.cursor);
    await new Promise((done) => setTimeout(done, pollMs));
  }
  return undefined;
}

function eventIdOf(record: GraftEventRecord): string {
  return record.eventId || record.idempotencyKey || `evt:${record.cursor}`;
}

function rememberEventId(seen: Set<string>, id: string): void {
  seen.add(id);
  if (seen.size > SEEN_IDS_CAP) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

function truncationGap(fromCursor: number, window: EventLogWindow): Json {
  return {
    kind: "unknown_gap",
    reason: "pruned",
    fromCursor: String(fromCursor),
    toCursor: String(window.truncatedBeforeCursor),
    droppedCount: window.droppedCount,
  };
}

function applyBackpressure<T>(
  items: T[],
  maxBuffer: number,
  policy: DropPolicy,
): { items: T[]; dropped: number } {
  if (items.length <= maxBuffer) return { items, dropped: 0 };
  const dropped = items.length - maxBuffer;
  return policy === "drop_oldest"
    ? { items: items.slice(dropped), dropped }
    : { items: items.slice(0, maxBuffer), dropped };
}

function clampBuffer(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) return fallback;
  return Math.min(num, MAX_BUFFER_CAP);
}

function toEvent(name: string, record: GraftEventRecord): Json {
  const cursor = String(record.cursor);
  return {
    name,
    cursor,
    eventId: eventIdOf(record),
    kind: record.kind,
    source: record.source ?? defaultEventSource(record.kind),
    ...(record.gapReason ? { gapReason: record.gapReason } : {}),
    ...(record.gapFromMs !== undefined ? { gapFromMs: record.gapFromMs } : {}),
    ...(record.gapToMs !== undefined ? { gapToMs: record.gapToMs } : {}),
    ...(record.truncatedBeforeCursor !== undefined
      ? { truncatedBeforeCursor: record.truncatedBeforeCursor }
      : {}),
    data: scrubSecrets({
      routineId: record.routineId,
      site: record.site,
      title: record.title,
      value: record.value,
      firedAt: record.firedAt,
      cursor,
    }),
  };
}

function sameEventCaller(left?: EventCaller, right?: EventCaller): boolean {
  return (
    left?.session === right?.session &&
    left?.principal === right?.principal &&
    left?.browserId === right?.browserId
  );
}

function eventOwned(caller: EventCaller | undefined, record: GraftEventRecord): boolean {
  if (!caller) return true;
  if (record.ownerPrincipal ? record.ownerPrincipal !== caller.principal : !caller.allowUnowned)
    return false;
  return !caller.browserId || record.browserId === caller.browserId;
}

function readDropPolicy(value: unknown): DropPolicy {
  return value === "drop_newest" ? "drop_newest" : "drop_oldest";
}

function collectMatches(
  records: GraftEventRecord[],
  query: Subscription,
  after: number,
  dedup: boolean,
): GraftEventRecord[] {
  return records.filter((record) => {
    if (record.cursor <= after || !matches(query, record)) return false;
    return !dedup || !query.seenIds.has(eventIdOf(record));
  });
}

function collectPushPending(
  records: GraftEventRecord[],
  subscription: Subscription,
): { pending: GraftEventRecord[]; maxCursor: number } {
  const pending: GraftEventRecord[] = [];
  let maxCursor = subscription.cursor;
  for (const record of records) {
    if (record.cursor <= subscription.cursor) continue;
    maxCursor = Math.max(maxCursor, record.cursor);
    if (matches(subscription, record) && !subscription.seenIds.has(eventIdOf(record))) {
      pending.push(record);
    }
  }
  return { pending, maxCursor };
}

function nextPollCursor(
  page: GraftEventRecord[],
  after: number,
  truncatedBeforeCursor: number,
  subscription: Subscription | undefined,
): number {
  const last = page.at(-1)?.cursor;
  if (last !== undefined) return last;
  return Math.max(after, truncatedBeforeCursor, subscription ? subscription.cursor : after);
}

function advanceSubscription(
  subscription: Subscription,
  page: GraftEventRecord[],
  nextCursor: number,
  window: EventLogWindow,
  truncated: boolean,
): void {
  for (const record of page) rememberEventId(subscription.seenIds, eventIdOf(record));
  subscription.cursor = nextCursor;
  if (truncated) subscription.reportedTruncatedTo = window.truncatedBeforeCursor;
}

function buildPollResponse(args: {
  query: Subscription;
  page: GraftEventRecord[];
  nextCursor: number;
  hasMore: boolean;
  window: EventLogWindow;
  after: number;
  truncated: boolean;
  droppedNow: number;
  subscription: Subscription | undefined;
}): Json {
  const totalDropped = args.subscription ? args.subscription.dropped : args.droppedNow;
  const overflowMeta =
    args.droppedNow > 0 || totalDropped > 0
      ? {
          overflowed: true,
          dropped: args.droppedNow,
          totalDropped,
          dropPolicy: args.query.dropPolicy,
        }
      : {};
  return {
    events: args.page.map((record) => toEvent(args.query.name, record)),
    cursor: String(args.nextCursor),
    hasMore: args.hasMore,
    ...(args.subscription ? { ackedCursor: String(args.subscription.ackedCursor) } : {}),
    ...(args.truncated ? { truncated: true, gap: truncationGap(args.after, args.window) } : {}),
    ...overflowMeta,
  };
}

const NON_ROUTINE_KINDS = new Set<GraftEventKind>([
  "handoff",
  "handoff-completed",
  "notification",
  "unknown_gap",
]);

function matchesStreamKind(name: string, kind: GraftEventKind): boolean {
  const expected = STREAMS.find((stream) => stream.name === name)?.kind;
  if (expected) return kind === expected;
  return !NON_ROUTINE_KINDS.has(kind);
}

function matchesFilter(filter: Filter, record: GraftEventRecord): boolean {
  if (filter.eventTypes?.length && !filter.eventTypes.includes(record.kind)) return false;
  if (filter.source && (record.source ?? defaultEventSource(record.kind)) !== filter.source)
    return false;
  if (filter.routineId && record.routineId !== filter.routineId) return false;
  if (filter.site && record.site !== filter.site) return false;
  return !filter.origin || matchesOrigin(filter.origin, record.site);
}

function matchesOrigin(origin: string, site: string): boolean {
  const wanted = origin.toLowerCase();
  const actual = site.toLowerCase();
  return actual === wanted || actual.endsWith(`.${wanted}`);
}

function matches(query: Subscription, record: GraftEventRecord): boolean {
  return (
    eventOwned(query.caller, record) &&
    matchesStreamKind(query.name, record.kind) &&
    matchesFilter(query.filter, record)
  );
}

function streamName(value: unknown): string {
  const name = value === undefined ? ALL : String(value);
  if (!STREAMS.some((stream) => stream.name === name)) throw new Error(`Unknown event ${name}`);
  return name;
}

function readSourceFilter(source: unknown): GraftEventSource | undefined {
  if (source === undefined) return undefined;
  if (source === "direct_event" || source === "polled_diff") return source;
  throw new Error(`Invalid event source ${String(source)}`);
}

function readEventTypesFilter(value: unknown): GraftEventKind[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.map((item) => {
    if (typeof item === "string" && VALID_KINDS.has(item as GraftEventKind))
      return item as GraftEventKind;
    throw new Error(`Unknown event type ${String(item)}`);
  });
  return valid.length ? valid : undefined;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function readFilter(value: unknown): Filter {
  if (!value || typeof value !== "object") return {};
  const raw = value as Json;
  const routineId = optionalNonEmptyString(raw.routineId);
  const site = optionalNonEmptyString(raw.site);
  const origin = optionalNonEmptyString(raw.origin);
  const source = readSourceFilter(raw.source);
  const eventTypes = readEventTypesFilter(raw.eventTypes);
  return {
    ...(routineId ? { routineId } : {}),
    ...(site ? { site } : {}),
    ...(origin ? { origin } : {}),
    ...(source ? { source } : {}),
    ...(eventTypes ? { eventTypes } : {}),
  };
}

function parseCursor(value: unknown): number {
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Invalid cursor");
  return cursor;
}
