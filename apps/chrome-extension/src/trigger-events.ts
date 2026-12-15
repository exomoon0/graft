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
}

/** The companion data for one page-observer message, or undefined when it is not one. */
export function domTriggerData(
  message: DomTriggerMessage | null | undefined,
  sender: Pick<chrome.runtime.MessageSender, "id" | "tab" | "url">,
  ownId: string,
): TriggerEventData | undefined {
  if (message?.kind !== "graft.native.dom-trigger" || sender.id !== ownId) return undefined;
  const url = sender.tab?.url ?? sender.url ?? "";
  if (!isWebUrl(url)) return undefined;
  const text = typeof message.text === "string" ? message.text.slice(0, 2000) : "";
  if (!text) return undefined;
  return {
    kind: "dom",
    url: url.slice(0, 2048),
    text,
    ...(typeof sender.tab?.id === "number" ? { tabId: sender.tab.id } : {}),
  };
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
