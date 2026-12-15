// Pure shapes for the live trigger bridge, worker side: what a browser event becomes before it
// is forwarded to the daemon (which re-validates everything against the same field allowlist).
// The daemon's bridge is the matcher; these helpers only decide what is worth forwarding — web
// pages only, so Graft's own extension pages never become trigger subjects.

export const TRIGGER_KINDS = ["url", "dom", "ws", "download"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** One forwarded event. Field-for-field the daemon trigger event the bridge re-validates. */
export interface TriggerEventData {
  kind: TriggerKind;
  url?: string;
  text?: string;
  selector?: string;
  payload?: string;
  filename?: string;
  mimeType?: string;
  tabId?: number;
}

export function isWebUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** tabs.onUpdated -> url event. Only a URL change on a web page counts as a navigation. */
export function urlTriggerEvent(
  tabId: number,
  changeInfo: { url?: string | undefined },
): TriggerEventData | undefined {
  const url = changeInfo.url ?? "";
  if (!isWebUrl(url)) return undefined;
  return { kind: "url", url: url.slice(0, 2048), tabId };
}

function baseName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? "").slice(0, 500);
}

/** A completed downloads.onChanged item -> download event (filename subject, URL fallback). */
export function downloadTriggerEvent(item: {
  filename?: string | undefined;
  finalUrl?: string | undefined;
  url?: string | undefined;
  mimeType?: string | undefined;
}): TriggerEventData | undefined {
  const filename = baseName(item.filename ?? "");
  const url = item.finalUrl || item.url || "";
  if (!filename && !url) return undefined;
  return {
    kind: "download",
    ...(filename ? { filename } : {}),
    ...(url ? { url: url.slice(0, 2048) } : {}),
    ...(item.mimeType ? { mimeType: item.mimeType.slice(0, 200) } : {}),
  };
}

function payloadText(data: unknown): string {
  if (typeof data === "string") return data.slice(0, 1000);
  try {
    return (JSON.stringify(data) ?? "").slice(0, 1000);
  } catch {
    return "";
  }
}

/** One recorded stream frame -> ws event. Only received WebSocket frames count. */
export function wsTriggerEvent(
  tabId: number,
  frame: { kind?: string; direction?: string; url?: string; data?: unknown },
): TriggerEventData | undefined {
  if (frame.kind !== "ws" || frame.direction !== "received") return undefined;
  const payload = payloadText(frame.data);
  return {
    kind: "ws",
    ...(frame.url ? { url: frame.url.slice(0, 2048) } : {}),
    ...(payload ? { payload } : {}),
    tabId,
  };
}

interface DomTriggerMessage {
  kind?: unknown;
  text?: unknown;
  selector?: unknown;
}

function boundedString(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function senderUrl(sender: Pick<chrome.runtime.MessageSender, "tab" | "url">): string {
  return sender.tab?.url ?? sender.url ?? "";
}

function senderTabId(sender: Pick<chrome.runtime.MessageSender, "tab">): number | undefined {
  return typeof sender.tab?.id === "number" ? sender.tab.id : undefined;
}

/** The companion data for one page-observer message, or undefined when it is not one. */
export function domTriggerData(
  message: DomTriggerMessage | null | undefined,
  sender: Pick<chrome.runtime.MessageSender, "id" | "tab" | "url">,
  ownId: string,
): TriggerEventData | undefined {
  if (message?.kind !== "graft.native.dom-trigger" || sender.id !== ownId) return undefined;
  const url = senderUrl(sender);
  if (!isWebUrl(url)) return undefined;
  const text = boundedString(message.text, 2000);
  const selector = boundedString(message.selector, 500);
  if (!text && !selector) return undefined;
  const data: TriggerEventData = { kind: "dom", url: url.slice(0, 2048) };
  if (text) data.text = text;
  if (selector) data.selector = selector;
  const tabId = senderTabId(sender);
  if (tabId !== undefined) data.tabId = tabId;
  return data;
}

interface DomObserverState {
  ensure: () => void;
}

/**
 * Injected into a web page (isolated world, serialized as-is by chrome.scripting: this function
 * must stay self-contained, referencing only page globals). Watches mutations outside Graft's
 * own overlay, debounces, and reports the page text PLUS descriptors of the elements the
 * mutation added (`div.gauntlet-dom-hit`, `#id.cls`): an inserted empty element changes no
 * innerText, and text-only reporting deduped it away forever — the `--on dom` dynamic-insertion
 * miss. Re-injection into a page that already has the observer re-arms it instead of stacking a
 * second one: it re-observes the CURRENT documentElement (SPA root swaps strand an observer on
 * the detached old root) and schedules a fresh report, so changes missed while disconnected
 * still surface. The daemon bridge re-checks every field; nothing here is trusted.
 */
export function installDomObserverPage(): void {
  const page = window as unknown as { __graftDomTriggerState?: DomObserverState };
  if (page.__graftDomTriggerState) return page.__graftDomTriggerState.ensure();
  const state = { last: "", timer: undefined as number | undefined, root: null as Element | null };
  const pending: string[] = [];
  const opts = { childList: true, subtree: true, characterData: true, attributes: true };
  const collect = (node: unknown): boolean => {
    const el = node as Record<string, unknown> | null;
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName ?? "").toLowerCase();
    const id = el.id ? "#" + String(el.id).slice(0, 64) : "";
    const names = typeof el.className === "string" ? el.className.split(/\s+/) : [];
    const cls = names
      .filter(Boolean)
      .slice(0, 4)
      .map((n) => "." + n.slice(0, 64))
      .join("");
    if (tag + id + cls) pending.push(tag + id + cls);
    return !!(tag + id + cls);
  };
  const ownOverlay = (node: unknown): boolean =>
    node instanceof Element && !!(node as Element).closest?.("[data-v-7f3a2c1e]");
  const report = (): void => {
    const text = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
    const selector = pending.splice(0, pending.length).join(" ").slice(0, 500);
    const combined = (text + " " + selector).trim();
    if (!combined || combined === state.last) return;
    state.last = combined;
    void chrome.runtime
      .sendMessage({ kind: "graft.native.dom-trigger", text, selector })
      .catch(() => undefined);
  };
  const schedule = (): void => {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = window.setTimeout(report, 300);
  };
  const observer = new MutationObserver((records) => {
    let hits = false;
    for (const record of records) {
      for (const node of Array.from(record.addedNodes))
        if (!ownOverlay(node) && collect(node)) hits = true;
      if (record.type !== "childList" && !ownOverlay(record.target) && collect(record.target))
        hits = true;
      else if (record.type === "characterData" && !ownOverlay(record.target)) hits = true;
    }
    if (hits) schedule();
  });
  const ensure = (): void => {
    const current = document.documentElement;
    if (current && current !== state.root) {
      observer.disconnect();
      observer.observe(current, opts);
      state.root = current;
    }
    schedule();
  };
  page.__graftDomTriggerState = { ensure };
  ensure();
  report();
}

/** The kinds a daemon sync frame turns listening on, or undefined when it is not one. */
export function parseTriggerSync(candidate: unknown): TriggerKind[] | undefined {
  const frame = candidate as { kind?: unknown; kinds?: unknown } | null;
  if (!frame || frame.kind !== "graft.trigger.sync" || !Array.isArray(frame.kinds))
    return undefined;
  return frame.kinds.filter(
    (kind): kind is TriggerKind =>
      typeof kind === "string" && (TRIGGER_KINDS as readonly string[]).includes(kind),
  );
}
