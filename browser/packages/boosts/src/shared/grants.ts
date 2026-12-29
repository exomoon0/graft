import type { Boost } from "./types.js";
import { mayConnect } from "../background/xhr.js";

// Least-privilege GM and destination (@grant / @connect) rules shared by the service worker,
// the injected runtime, and normalization. Neither boosts nor userscripts bypass these checks.

/** Privileged service-worker operations and the GM API names that grant them. */
export const GM_OP_GRANTS: Record<string, string[]> = {
  xhr: ["xmlhttpRequest", "xmlHttpRequest"],
  ws: ["webSocket"],
  "ws.send": ["webSocket"],
  "ws.close": ["webSocket"],
  download: ["download"],
  notify: ["notification"],
  clipboard: ["setClipboard"],
  "tab.open": ["openInTab"],
  "tab.close": ["openInTab"],
  "cookie.list": ["cookie"],
  "cookie.set": ["cookie"],
  "cookie.delete": ["cookie"],
  "tab.get": ["getTab"],
  "tab.save": ["saveTab"],
  "tabs.list": ["getTabs"],
  "audio.mute": ["audio"],
  "audio.state": ["audio"],
  "liveView.push": ["liveView"],
  api: ["api"],
  companion: ["companion"],
};

/**
 * Non-privileged, page-local or boost-private GM helpers kept available to `kind: "boost"`
 * without requiring an explicit @grant entry. Userscripts still require @grant for every API.
 */
export const LOCAL_BOOST_GM_APIS: ReadonlySet<string> = new Set([
  "getValue",
  "setValue",
  "deleteValue",
  "listValues",
  "getValues",
  "setValues",
  "deleteValues",
  "addValueChangeListener",
  "removeValueChangeListener",
  "getResourceText",
  "getResourceURL",
  "registerMenuCommand",
  "unregisterMenuCommand",
  "addStyle",
  "addElement",
  "onStop",
  "log",
]);

function normalizeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function normalizeGrantList(values: unknown): string[] {
  return normalizeStringList(values);
}

export function normalizeConnectList(values: unknown): string[] {
  return normalizeStringList(values);
}

export function effectiveGrants(boost: Pick<Boost, "meta">): string[] {
  return normalizeGrantList(boost.meta?.grant);
}

export function effectiveConnect(boost: Pick<Boost, "meta">): string[] {
  return normalizeConnectList(boost.meta?.connect);
}

/** Whether a boost or userscript holds the explicit grant required for a service-worker op. */
export function isOperationGranted(boost: Pick<Boost, "kind" | "meta">, op: string): boolean {
  const names = GM_OP_GRANTS[op];
  if (!names) return true;
  const grants = effectiveGrants(boost);
  return names.some((name) => grants.includes(`GM_${name}`) || grants.includes(`GM.${name}`));
}

/** Whether the runtime should expose a GM API name under the script's explicit grants. */
export function isRuntimeApiAllowed(
  config: { grants: string[]; localBoostApis?: boolean },
  name: string,
  asyncAlias?: string,
): boolean {
  if (config.localBoostApis && LOCAL_BOOST_GM_APIS.has(name)) return true;
  const grants = config.grants;
  return (
    grants.includes(`GM_${name}`) ||
    grants.includes(`GM.${name}`) ||
    (asyncAlias ? grants.includes(`GM.${asyncAlias}`) : false)
  );
}

/**
 * Whether a boost or userscript may connect to `url` (XHR, WebSocket, or cookie access).
 * Always passes the explicit connect list (empty when undeclared, never `undefined`), so
 * cross-origin destinations are denied unless explicitly approved.
 */
export function isConnectAllowed(
  boost: Pick<Boost, "kind" | "meta">,
  url: string,
  pageUrl?: string,
): boolean {
  return mayConnect(url, pageUrl, effectiveConnect(boost));
}
