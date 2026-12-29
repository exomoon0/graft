import { pushConsole, type ConsoleEntry } from "./native-browser-console-ring.js";
import type { BrowserExecutorRequest, BrowserTargetKey } from "@browserkit/protocol";
import { send } from "./cdp/send.js";
import { onEngineInstall } from "./native-engine-install.js";
import { forgetStealth, tapsNeedRuntime } from "./stealth.js";
import { forgetProtectedFrames, redactorForTab } from "./cdp/protected-frames.js";

export { setProtectedFrameMode, protectedFrameMode } from "./cdp/protected-frames.js";

interface EventItem {
  method: string;
  params: Record<string, unknown>;
  at: number;
  tabId: number;
}
interface Subscription {
  chatId: string;
  target: BrowserTargetKey;
  event: string;
  sessionId?: string;
  expires: number;
  queue: EventItem[];
  dropped: number;
  wake?: (() => void) | undefined;
  error?: string;
}
const subscriptions = new Map<string, Subscription>();
/** Per-tab index so the event pump does no work for tabs nobody listens on. */
const subscriptionsByTab = new Map<number, Set<string>>();

function addSubscription(id: string, entry: Subscription): void {
  subscriptions.set(id, entry);
  let ids = subscriptionsByTab.get(entry.target.tabId);
  if (!ids) subscriptionsByTab.set(entry.target.tabId, (ids = new Set()));
  ids.add(id);
}

function removeSubscription(id: string): void {
  const entry = subscriptions.get(id);
  if (!entry) return;
  subscriptions.delete(id);
  const ids = subscriptionsByTab.get(entry.target.tabId);
  if (!ids) return;
  ids.delete(id);
  if (!ids.size) subscriptionsByTab.delete(entry.target.tabId);
}

/** True while at least one agent-visible event listener is attached to this tab. */
export function hasBrowserEventSubscribers(tabId: number): boolean {
  return (subscriptionsByTab.get(tabId)?.size ?? 0) > 0;
}

export function publishBrowserEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
): void {
  // Fast path: no listener on this tab means no redaction, admission or queue work at all.
  // A subscribe registers its tab synchronously, so the very next event is delivered again.
  if (!hasBrowserEventSubscribers(tabId)) return;
  // Agent-visible stream only: protected frames are redacted here (suppress by default);
  // the engine's own internal listeners keep their events. Retract/restore synthetics
  // are published through the same queue below, never re-filtered.
  const redactor = redactorForTab(tabId);
  const admitted = redactor.handle({ method, params });
  for (const event of admitted) enqueueBrowserEvent(tabId, event.method, event.params, sessionId);
}

function enqueueBrowserEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
): void {
  const ids = subscriptionsByTab.get(tabId);
  if (!ids?.size) return;
  for (const id of [...ids]) {
    const entry = subscriptions.get(id);
    if (!entry) {
      ids.delete(id);
      continue;
    }
    if (entry.expires < Date.now()) {
      removeSubscription(id);
      entry.error = "Subscription expired";
      entry.wake?.();
      continue;
    }
    if (entry.target.tabId !== tabId || entry.event !== method || entry.sessionId !== sessionId)
      continue;
    const limits = eventLimits(method);
    const encoded = JSON.stringify(params);
    if (encoded.length > limits.bytes) {
      entry.dropped++;
      continue;
    }
    entry.queue.push({ method, params, at: Date.now(), tabId });
    if (entry.queue.length > limits.queue) {
      entry.queue.shift();
      entry.dropped++;
    }
    entry.wake?.();
  }
}
// Screencast frames are images: they get room to pass through, and are acknowledged here so Chrome
// keeps sending them however fast the consumer drains.
function eventLimits(method: string): { bytes: number; queue: number } {
  if (method === "Page.screencastFrame") return { bytes: 900_000, queue: 240 };
  // Chrome batches trace records into large Tracing.dataCollected payloads; the generic 16 KB
  // event cap silently dropped whole batches, leaving page.trace() with zero events.
  if (method === "Tracing.dataCollected") return { bytes: 16 * 1024 * 1024, queue: 256 };
  if (method === "HeapProfiler.addHeapSnapshotChunk") return { bytes: 4 * 1024 * 1024, queue: 128 };
  return { bytes: 16000, queue: 16 };
}
function acknowledgeFrame(source: chrome.debugger.Debuggee, params: unknown): void {
  const sessionId = (params as { sessionId?: number } | undefined)?.sessionId;
  if (sessionId !== undefined)
    void send(
      source,
      "Page.screencastFrameAck",
      { sessionId },
      { label: "acknowledgeFrame" },
    ).catch(() => undefined);
}
onEngineInstall(() => {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method === "Page.screencastFrame") acknowledgeFrame(source, params);
    if (source.tabId !== undefined)
      publishBrowserEvent(
        source.tabId,
        method,
        (params ?? {}) as Record<string, unknown>,
        source.sessionId,
      );
  });
  chrome.tabs.onRemoved.addListener((tabId) => invalidateBrowserEvents(tabId, "Tab closed"));
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined)
      invalidateBrowserEvents(source.tabId, "Browser transport detached");
  });
});
export function invalidateBrowserEvents(tabId: number, reason: string): void {
  forgetProtectedFrames(tabId);
  for (const entry of subscriptions.values())
    if (entry.target.tabId === tabId) {
      entry.error = reason;
      entry.wake?.();
    }
}
export function releaseBrowserEvents(chatId?: string): void {
  for (const [id, entry] of [...subscriptions])
    if (!chatId || entry.chatId === chatId) {
      entry.error = "Browser workflow released";
      entry.wake?.();
      removeSubscription(id);
    }
}
type EventRequest = BrowserExecutorRequest & {
  step: Extract<BrowserExecutorRequest["step"], { op: "event" }>;
};
export async function executeBrowserEvent(
  request: EventRequest,
  debuggee: chrome.debugger.Debuggee & { sessionId?: string },
): Promise<unknown> {
  const step = request.step;
  if (step.action === "subscribe") return subscribe(request, debuggee);
  const id = step.subscriptionId ?? "",
    entry = subscriptions.get(id);
  assertSubscription(entry, request);
  if (step.action === "dispose") {
    removeSubscription(id);
    entry.error = "Subscription disposed";
    entry.wake?.();
    if (shouldReleaseChooser(entry))
      await send(
        { ...debuggee, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) },
        "Page.setInterceptFileChooserDialog",
        { enabled: false },
        { label: "executeBrowserEvent" },
      ).catch(() => undefined);
    return { disposed: true };
  }
  if (!entry.queue.length && !entry.error && step.timeoutMs)
    await waitForEvent(entry, step.timeoutMs);
  if (entry.error) throw new Error(entry.error);
  if (entry.expires < Date.now())
    throw new Error("Event subscription expired; register a new listener");
  entry.expires = Date.now() + 60000;
  return { events: drainEvents(entry), dropped: entry.dropped };
}
function shouldReleaseChooser(entry: Subscription): boolean {
  return (
    entry.event === "Page.fileChooserOpened" &&
    ![...subscriptions.values()].some(
      (other) =>
        other.event === entry.event &&
        other.target.tabId === entry.target.tabId &&
        other.sessionId === entry.sessionId,
    )
  );
}
function waitForEvent(entry: Subscription, timeout: number): Promise<void> {
  if (entry.wake) throw new Error("A subscription already has a waiting consumer");
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      entry.wake = undefined;
      resolve();
    };
    const timer = setTimeout(finish, timeout);
    entry.wake = finish;
  });
}

async function subscribe(
  request: EventRequest,
  debuggee: chrome.debugger.Debuggee & { sessionId?: string },
): Promise<unknown> {
  const step = request.step;
  for (const [id, entry] of [...subscriptions])
    if (entry.expires < Date.now()) {
      entry.error = "Subscription expired";
      entry.wake?.();
      removeSubscription(id);
    }

  if (
    !step.event ||
    !/^(Page|Network|Runtime|DOM|Tracing)\.[A-Za-z]+$|^(popup|popup\.closed|popup\.returned|handoff|download)$/.test(
      step.event,
    )
  )
    throw new Error("UNSUPPORTED");
  if (step.event.startsWith("Runtime.") && debuggee.tabId !== undefined)
    await enableConsoleCapture(debuggee.tabId);
  if (subscriptions.size >= 128)
    throw new Error("Too many browser subscriptions; dispose unused listeners");
  const domain = step.event.split(".")[0];
  if (!["popup", "download", "Tracing"].includes(domain ?? ""))
    await send(debuggee, domain + ".enable", undefined, { label: "subscribe" });
  if (step.event === "Page.fileChooserOpened")
    await send(
      debuggee,
      "Page.setInterceptFileChooserDialog",
      { enabled: true },
      {
        label: "subscribe",
      },
    );
  const subscriptionId = crypto.randomUUID();
  addSubscription(subscriptionId, {
    chatId: request.chatId,
    target: step.target,
    event: step.event,
    ...(debuggee.sessionId ? { sessionId: debuggee.sessionId } : {}),
    expires: Date.now() + 60000,
    queue: [],
    dropped: 0,
  });
  return { subscriptionId, registered: true };
}

function assertSubscription(
  entry: Subscription | undefined,
  request: EventRequest,
): asserts entry is Subscription {
  if (
    !entry ||
    entry.chatId !== request.chatId ||
    JSON.stringify(entry.target) !== JSON.stringify(request.step.target)
  )
    throw new Error("INVALID_TARGET");
}
function drainEvents(entry: Subscription): EventItem[] {
  const result: EventItem[] = [];
  let size = 0;
  const cap =
    entry.event === "Page.screencastFrame"
      ? 700_000
      : entry.event === "Tracing.dataCollected"
        ? 8 * 1024 * 1024
        : entry.event === "HeapProfiler.addHeapSnapshotChunk"
          ? 4 * 1024 * 1024
          : 100000;
  while (entry.queue.length && size < cap) {
    const item = entry.queue.shift();
    if (!item) break;
    size += JSON.stringify(item).length;
    result.push(item);
  }
  return result;
}

interface Diagnostics {
  console: ConsoleEntry[];
  network: { url: string; status?: number; error?: string }[];
}
const buffers = new Map<number, Diagnostics>();
const requests = new Map<string, { url: string; status?: number; error?: string }>();
const enabled = new Set<number>();

/** Creates the diagnostics buffer at attach. Does not enable Network; the first action does. */
export function armDiagnostics(tabId: number): void {
  if (!buffers.has(tabId)) buffers.set(tabId, { console: [], network: [] });
}

export function diagnosticsArmed(tabId: number): boolean {
  return buffers.has(tabId);
}

export async function enableDiagnostics(tabId: number): Promise<void> {
  if (enabled.has(tabId)) return;
  enabled.add(tabId);
  buffers.set(tabId, { console: [], network: [] });
  await send({ tabId }, "Network.enable", undefined, { label: "enableDiagnostics" }).catch(
    () => undefined,
  );
}

// Runtime.enable is the signal anti-automation scripts look for (console serialization side
// effects), so console capture starts only once the agent asks for diagnostics or Runtime events.
const runtimeEnabled = new Set<number>();
export async function enableConsoleCapture(tabId: number): Promise<void> {
  if (runtimeEnabled.has(tabId)) return;
  runtimeEnabled.add(tabId);
  await send({ tabId }, "Runtime.enable", undefined, { label: "enableConsoleCapture" }).catch(
    () => undefined,
  );
}
/** Turns console capture off again: a page can detect the Runtime domain, so it is opt-in. */
export async function disableConsoleCapture(tabId: number): Promise<void> {
  if (!runtimeEnabled.delete(tabId)) return;
  if (tapsNeedRuntime(tabId)) return;
  await send({ tabId }, "Runtime.disable", undefined, { label: "disableConsoleCapture" }).catch(
    () => undefined,
  );
}
export function consoleCaptureEnabled(tabId: number): boolean {
  return runtimeEnabled.has(tabId);
}
export function readDiagnostics(tabId: number, clear = false): Diagnostics {
  const buffer = buffers.get(tabId) ?? { console: [], network: [] };
  const result = structuredClone(buffer);
  if (clear) {
    buffer.console.length = 0;
    buffer.network.length = 0;
  }
  return result;
}
/** A dialog line the policy already decided: accepted, dismissed, or a [warn]. */
export function notePageConsole(tabId: number, level: string, text: string): void {
  const buffer = buffers.get(tabId);
  if (!buffer) return;
  pushConsole(buffer.console, level, text);
}

export function forgetDiagnostics(tabId: number): void {
  buffers.delete(tabId);
  runtimeEnabled.delete(tabId);
  enabled.delete(tabId);
  forgetStealth(tabId);
  for (const key of requests.keys()) if (key.startsWith(tabId + ":")) requests.delete(key);
}
onEngineInstall(() => {
  chrome.debugger.onEvent.addListener((source, method, raw) => {
    if (source.tabId === undefined) return;
    const buffer = buffers.get(source.tabId);
    if (!buffer) return;
    const params = (raw ?? {}) as Record<string, unknown>;
    // The dialog policy writes the line (accepted, dismissed, or [warn]); it is not always accepted.
    if (method === "Page.javascriptDialogOpening") return;
    if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown")
      captureConsole(buffer, method, params);
    else captureNetwork(source.tabId, buffer, method, params);
  });
});
function captureConsole(
  buffer: Diagnostics,
  method: string,
  params: Record<string, unknown>,
): void {
  if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails as
      { text?: string; exception?: { description?: string } } | undefined;
    pushConsole(buffer.console, "error", String(details?.exception?.description ?? details?.text));
    return;
  }
  const args = params.args as { value?: unknown; description?: string }[] | undefined;
  pushConsole(
    buffer.console,
    String(params.type),
    (args ?? []).map((arg) => String(arg.value ?? arg.description ?? "")).join(" "),
  );
}
function captureNetwork(
  tabId: number,
  buffer: Diagnostics,
  method: string,
  params: Record<string, unknown>,
): void {
  const key = tabId + ":" + String(params.requestId);
  if (method === "Network.requestWillBeSent") {
    const request = params.request as { url?: string } | undefined;
    const entry = { url: String(request?.url ?? "").slice(0, 2048) };
    requests.set(key, entry);
    buffer.network.push(entry);
    if (requests.size > 800) requests.delete(requests.keys().next().value ?? "");
    if (buffer.network.length > 80) buffer.network.shift();
  } else {
    const entry = requests.get(key);
    if (!entry) return;
    if (method === "Network.responseReceived") {
      const status = (params.response as { status?: number }).status;
      if (typeof status === "number") entry.status = status;
    }
    if (method === "Network.loadingFailed") entry.error = String(params.errorText).slice(0, 300);
    if (["Network.loadingFinished", "Network.loadingFailed"].includes(method)) requests.delete(key);
  }
}
