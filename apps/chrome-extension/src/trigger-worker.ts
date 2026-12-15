import { askCore } from "./companion-requests.js";
import { onTriggerWsFrame, setWsTriggerActive } from "@browserkit/engine/native-browser-trigger-ws";
import {
  domTriggerData,
  downloadTriggerEvent,
  isWebUrl,
  parseTriggerSync,
  urlTriggerEvent,
  wsTriggerEvent,
  type TriggerEventData,
  type TriggerKind,
} from "./trigger-events.js";

// The worker side of the live trigger bridge. The daemon's bridge decides which kinds exist
// (sync frame on connect and whenever triggers.json changes); this worker then listens on the
// matching Chrome events and forwards each one to the daemon, which matches and dispatches.
// Forwarding is fire-and-forget: a down daemon just drops events until the next sync/restart.
// DOM text is watched by a small injected observer (below); ws frames come from the engine tap.

const kinds = new Set<TriggerKind>();
let installed = false;
// A chatty socket must not flood the daemon socket: ws forwards are capped per second, and the
// daemon's bridge dedupes identical subjects on top of that.
const WS_FORWARDS_PER_SECOND = 20;
let wsWindowStart = 0;
let wsForwarded = 0;

function forward(event: TriggerEventData): void {
  if (!kinds.has(event.kind)) return;
  void askCore("trigger", event as unknown as Record<string, unknown>).catch(() => undefined);
}

function forwardWs(event: TriggerEventData): void {
  const now = Date.now();
  if (now - wsWindowStart > 1000) {
    wsWindowStart = now;
    wsForwarded = 0;
  }
  if (++wsForwarded > WS_FORWARDS_PER_SECOND) return;
  forward(event);
}

/** The daemon sync frame: which kinds to listen for now. True when the message was one. */
export function handleTriggerSync(candidate: unknown): boolean {
  const next = parseTriggerSync(candidate);
  if (!next) return false;
  setTriggerKinds(next);
  return true;
}

function setTriggerKinds(next: readonly TriggerKind[]): void {
  const hadDom = kinds.has("dom");
  const hadWs = kinds.has("ws");
  kinds.clear();
  for (const kind of next) kinds.add(kind);
  if (kinds.has("ws") !== hadWs) setWsTriggerActive(kinds.has("ws"));
  if (kinds.has("dom") && !hadDom) void injectDomIntoOpenTabs();
}

async function injectDomIntoOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tab of tabs)
    if (tab.id !== undefined && isWebUrl(tab.url)) void injectDomObserver(tab.id);
}

async function injectDomObserver(tabId: number): Promise<void> {
  await chrome.scripting
    .executeScript({ target: { tabId }, func: installDomObserver })
    .catch(() => undefined);
}

/**
 * Injected into a web page (isolated world, serialized as-is: no outer references). Watches for
 * mutations outside Graft's own overlay, debounces, and reports the page's text when it changes.
 * The daemon bridge re-checks every field, so nothing here is trusted.
 */
async function installDomObserver(): Promise<void> {
  const page = window as unknown as { __graftDomTrigger?: boolean };
  if (page.__graftDomTrigger) return;
  page.__graftDomTrigger = true;
  let last = "";
  let timer: number | undefined;
  const read = (): string =>
    (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
  const report = (): void => {
    const text = read();
    if (!text || text === last) return;
    last = text;
    void chrome.runtime
      .sendMessage({ kind: "graft.native.dom-trigger", text })
      .catch(() => undefined);
  };
  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = window.setTimeout(report, 300);
  };
  const ownOverlay = (node: unknown): boolean =>
    node instanceof Element && !!node.closest?.("[data-v-7f3a2c1e]");
  new MutationObserver((records) => {
    if (records.every((record) => ownOverlay(record.target))) return;
    schedule();
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  report();
}

/** Registers the always-on Chrome listeners once; each checks the synced kinds before firing. */
export function installTriggerEvents(): void {
  if (installed) return;
  installed = true;
  onTriggerWsFrame((tabId, frame) => {
    const event = wsTriggerEvent(tabId, frame);
    if (event) forwardWs(event);
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    const event = urlTriggerEvent(tabId, info);
    if (event) forward(event);
    if (kinds.has("dom") && info.status === "complete" && isWebUrl(tab.url))
      void injectDomObserver(tabId);
  });
  chrome.downloads.onChanged.addListener((delta) => {
    if (!kinds.has("download") || delta.state?.current !== "complete") return;
    void chrome.downloads
      .search({ id: delta.id })
      .then((items) => {
        const event = downloadTriggerEvent(items[0] ?? {});
        if (event) forward(event);
      })
      .catch(() => undefined);
  });
  chrome.runtime.onMessage.addListener((message: { kind?: unknown } | null, sender) => {
    const data = domTriggerData(message, sender, chrome.runtime.id);
    if (data) forward(data);
    return false;
  });
}
