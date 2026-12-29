import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir } from "node:fs/promises";
import {
  TRIGGER_KINDS,
  dispatchTrigger,
  eventSubject,
  isTriggerKind,
  loadTriggers,
  matchesTrigger,
  triggersPath,
  type DispatchOutcome,
  type TriggerEvent,
  type TriggerKind,
  type TriggerRecord,
} from "@graft/location";

// The live end of `graft trigger`: the daemon owns matching and dispatch, the extension owns
// the browser listeners. The bridge loads triggers.json at start (so triggers created before a
// restart fire again), watches the file (create/delete from the CLI take effect live, no daemon
// RPC), tells every connected browser which kinds to listen for, and receives the events the
// extension forwards over the companion channel. Loop guards: non-web pages never match, a
// trigger already firing swallows further matches, and one subject refires at most once per
// dedupe window — so a --run cell that itself navigates or mutates the page cannot storm itself.

export interface TriggerBridgeOptions {
  dataDirectory: string;
  /** Sends one sync frame to every connected browser (daemon -> extension). */
  broadcast: (message: Record<string, unknown>) => void;
  /**
   * Runs one --run hook in a browser cell owned by that trigger. The matched event rides
   * along so the cell can pin itself to the browser the event came from (its tab's owner):
   * an unpinned trigger chat meets AMBIGUOUS_BROWSER whenever more than one browser is
   * connected, which is how a live --run silently never fired while --webhook did.
   */
  runCell: (trigger: TriggerRecord, code: string, event: TriggerEvent) => Promise<unknown>;
  /** Returns true when an active human handoff pause blocks dispatch for this trigger/event. */
  isHandoffPaused?: (trigger: TriggerRecord, event: TriggerEvent) => boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Minimum gap between two firings of one trigger on the identical subject. Default 1000ms. */
  dedupeMs?: number;
  /** Where a failed dispatch is reported. Default: stderr via console.error. */
  logError?: (message: string) => void;
}

/** The one-line daemon log for a dispatch that matched but did not succeed. */
export function formatDispatchFailure(triggerId: string, outcome: DispatchOutcome): string {
  const via = outcome.via ?? "dispatch";
  const error = (outcome.error ?? "unknown error").replace(/\s+/g, " ").trim().slice(0, 300);
  return `trigger ${triggerId} ${via} failed: ${error}`;
}

export interface TriggerReceiveResult {
  accepted: boolean;
  fired: { triggerId: string; outcome: DispatchOutcome }[];
  /** Trigger ids a match was swallowed for by a loop guard (in flight, or inside the window). */
  suppressed: string[];
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.slice(0, max) : "";

function protocolOf(url: string): string {
  try {
    return new URL(url).protocol;
  } catch {
    return "";
  }
}

function tabIdOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const BOUNDED_FIELDS: readonly (readonly [keyof TriggerEvent, number])[] = [
  ["text", 2000],
  ["selector", 500],
  ["payload", 1000],
  ["filename", 500],
  ["mimeType", 200],
];

/**
 * One forwarded event, bounded to the allowlisted trigger fields, or undefined when it can never
 * fire a trigger: unknown kind, or a page/socket address outside the web (Graft's own extension
 * pages, chrome:// and friends are loop sources, never trigger subjects).
 */
function subjectAllowed(kind: TriggerKind, url: string): boolean {
  const protocol = protocolOf(url);
  if (kind === "url" || kind === "dom") return protocol === "http:" || protocol === "https:";
  if (kind === "ws") return !url || ["ws:", "wss:", "http:", "https:"].includes(protocol);
  return true;
}

export function readTriggerEvent(data: Record<string, unknown>): TriggerEvent | undefined {
  if (!isTriggerKind(data.kind)) return undefined;
  const url = text(data.url, 2048);
  if (!subjectAllowed(data.kind, url)) return undefined;
  const event: TriggerEvent = { kind: data.kind, ...(url ? { url } : {}) };
  const fields = event as unknown as Record<string, unknown>;
  for (const [key, max] of BOUNDED_FIELDS) {
    const value = text(data[key], max);
    if (value) fields[key] = value;
  }
  const tabId = tabIdOf(data.tabId);
  if (tabId !== undefined) event.tabId = tabId;
  return event;
}

export class TriggerBridge {
  private triggers: TriggerRecord[] = [];
  private kinds: TriggerKind[] = [];
  private watcher: FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private reloading: Promise<void> = Promise.resolve();
  private readonly inFlight = new Set<string>();
  private readonly lastFired = new Map<string, number>();
  private closed = false;

  constructor(private readonly options: TriggerBridgeOptions) {}

  /** Loads the stored triggers, watches the file, and syncs the kinds to connected browsers. */
  async start(): Promise<TriggerKind[]> {
    await mkdir(this.options.dataDirectory, { recursive: true });
    await this.reload();
    const name = triggersPath(this.options.dataDirectory).split(/[\\/]/).pop();
    this.watcher = watch(this.options.dataDirectory, (_type, file) => {
      if (file && String(file) !== name) return;
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = setTimeout(() => void this.reload().catch(() => undefined), 75);
      this.debounce.unref();
    });
    this.watcher.on("error", () => undefined);
    return this.kinds;
  }

  /** Re-reads triggers.json (the file watch calls this; tests may too). Syncs when kinds move. */
  reload(): Promise<void> {
    const next = this.reloading.then(() => this.loadNow());
    this.reloading = next.catch(() => undefined);
    return next;
  }

  private async loadNow(): Promise<void> {
    if (this.closed) return;
    this.triggers = await loadTriggers(this.options.dataDirectory);
    const kinds = TRIGGER_KINDS.filter((kind) => this.triggers.some((t) => t.on === kind));
    const changed = kinds.join() !== this.kinds.join();
    this.kinds = kinds;
    if (changed) this.options.broadcast(this.syncMessage());
  }

  /** The frame every browser gets on connect and whenever the enabled kinds change. */
  syncMessage(): Record<string, unknown> {
    return { kind: "graft.trigger.sync", kinds: [...this.kinds] };
  }

  enabledKinds(): readonly TriggerKind[] {
    return this.kinds;
  }

  /** One forwarded browser event: match it against the loaded triggers and fire what matches. */
  async receive(data: Record<string, unknown>): Promise<TriggerReceiveResult> {
    const event = readTriggerEvent(data);
    if (!event || this.closed) return { accepted: false, fired: [], suppressed: [] };
    const fired: TriggerReceiveResult["fired"] = [];
    const suppressed: string[] = [];
    for (const trigger of this.triggers) {
      if (!matchesTrigger(trigger, event)) continue;
      if (this.shouldSuppress(trigger, event)) {
        suppressed.push(trigger.id);
        continue;
      }
      this.inFlight.add(trigger.id);
      try {
        const outcome = await dispatchTrigger(trigger, event, {
          ...(this.options.fetchFn ? { fetchFn: this.options.fetchFn } : {}),
          runCode: (code) => this.options.runCell(trigger, code, event),
        });
        fired.push({ triggerId: trigger.id, outcome });
        // A matched-but-failed firing must never vanish: the extension fire-and-forgets
        // these events, so the daemon log is the only place the failure can surface.
        if (outcome.matched && !outcome.ok) this.logFailure(trigger.id, outcome);
      } catch (error) {
        this.logFailure(trigger.id, {
          matched: true,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.inFlight.delete(trigger.id);
      }
    }
    return { accepted: true, fired, suppressed };
  }

  private logFailure(triggerId: string, outcome: DispatchOutcome): void {
    const message = formatDispatchFailure(triggerId, outcome);
    try {
      (this.options.logError ?? ((line: string) => console.error(line)))(message);
    } catch {
      // Logging must never break dispatch.
    }
  }

  private shouldSuppress(trigger: TriggerRecord, event: TriggerEvent): boolean {
    return (
      this.options.isHandoffPaused?.(trigger, event) === true ||
      this.inFlight.has(trigger.id) ||
      this.insideWindow(trigger.id, event)
    );
  }

  private insideWindow(triggerId: string, event: TriggerEvent): boolean {
    const subject = eventSubject(event);
    const key = `${triggerId}:${createHash("sha256").update(subject).digest("hex").slice(0, 16)}`;
    const now = (this.options.now ?? Date.now)();
    const last = this.lastFired.get(key);
    if (last !== undefined && now - last < (this.options.dedupeMs ?? 1000)) return true;
    this.lastFired.set(key, now);
    if (this.lastFired.size > 1024) this.lastFired.delete(this.lastFired.keys().next().value ?? "");
    return false;
  }

  close(): void {
    this.closed = true;
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.watcher = undefined;
  }
}

let sink: ((data: Record<string, unknown>) => Promise<unknown>) | undefined;

/** Set by the production runtime; companion requests of kind "trigger" go here. */
export function setTriggerSink(next: typeof sink): void {
  sink = next;
}

export function deliverTrigger(data: Record<string, unknown>): Promise<unknown> {
  if (!sink) throw new Error("Trigger events are not ready");
  return sink(data);
}
