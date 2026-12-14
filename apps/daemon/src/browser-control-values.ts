import { WebSocket } from "ws";
import {
  BrowserPopupSchema,
  type BrowserExecutorResult,
  type BrowserStep,
  type BrowserTargetKey,
} from "@graft/protocol";
import type { BrowserInventoryRegistry } from "./browser-inventory-registry.js";

export function listBrowserTabs(
  step: Extract<BrowserStep, { op: "listTabs" }>,
  executors: Map<string, WebSocket>,
  inventories?: BrowserInventoryRegistry,
): { result?: BrowserExecutorResult; code?: string } {
  if (![...executors.values()].some((socket) => socket.readyState === WebSocket.OPEN))
    return { code: "BROWSER_OFFLINE" };
  const tabs = [...executors.keys()].flatMap((clientId) => inventories?.get(clientId)?.tabs ?? []);
  const visible = tabs.filter(
    (tab) =>
      drivableTab(tab) &&
      (!step.query || `${tab.title} ${tab.url}`.toLowerCase().includes(step.query.toLowerCase())),
  );
  return { result: { kind: "tabs", tabs: visible.slice(0, 256) } };
}
export function safeUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
/** A tab the agent may use: a web page or one of Graft's own pages (the engine marks them). */
export function drivableTab(tab: { url: string; graftUi?: boolean | undefined }): boolean {
  return tab.graftUi === true || safeUrl(tab.url);
}
export function normalizedUrl(value: string): string {
  return new URL(value).href;
}
export function targetIdentity(target: BrowserTargetKey): string {
  return `${target.clientInstanceId}/${target.browserRunId}/${target.tabId}/${target.tabIncarnation}`;
}
export function sameTarget(left: BrowserTargetKey, right: BrowserTargetKey): boolean {
  return targetIdentity(left) === targetIdentity(right);
}

/** A browser that dropped in the last minute may be reconnecting; otherwise fail fast. */
export const RECONNECT_GRACE_MS = 60_000;
export const NO_BROWSER_WAIT_MS = 4_000;

export function browserWaitMs(lastDrop: number | undefined, now = Date.now()): number {
  return lastDrop !== undefined && now - lastDrop < RECONNECT_GRACE_MS
    ? RECONNECT_GRACE_MS - (now - lastDrop)
    : NO_BROWSER_WAIT_MS;
}

/** Sends one browser.release body to every open executor socket. */
export function broadcastRelease(
  sockets: Iterable<WebSocket>,
  body: Record<string, unknown>,
): void {
  for (const socket of sockets)
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ kind: "browser.release", ...body }));
}

export interface PopupAdoption {
  socketClientId: string | undefined;
  associated(chatId: string, target: BrowserTargetKey): boolean;
  liveTarget(target: BrowserTargetKey): BrowserTargetKey | undefined;
  setAssociation(chatId: string, target: BrowserTargetKey): void;
}

/** Adopts a popup a chat's tab opened, when the sending browser and association still agree. */
export function adoptPopup(candidate: unknown, deps: PopupAdoption): boolean {
  const popup = BrowserPopupSchema.safeParse(candidate);
  if (!popup.success) return false;
  const { chatId, opener, tab } = popup.data;
  if (
    deps.socketClientId !== opener.clientInstanceId ||
    !deps.associated(chatId, opener) ||
    tab.target.clientInstanceId !== opener.clientInstanceId ||
    tab.target.browserRunId !== opener.browserRunId ||
    !safeUrl(tab.url)
  )
    return true;
  const live = deps.liveTarget(tab.target);
  if (live) deps.setAssociation(chatId, live);
  return true;
}

/** Whether a captured context URL still names this tab's page: attached, or stale (it moved). */
export function contextStale(tabUrl: string, capturedUrl: string): boolean {
  return !safeUrl(capturedUrl) || normalizedUrl(tabUrl) !== normalizedUrl(capturedUrl);
}

/** The openTab step with its owner title and space filled in, when the chat defaults give them. */
export function namedOpenStep<
  T extends { ownerTitle?: string | undefined; space?: "window" | "tabs" | undefined },
>(step: T, title: string | undefined, space: "window" | "tabs" | undefined): T {
  return { ...step, ...(title ? { ownerTitle: title } : {}), ...(space ? { space } : {}) };
}

/** The crisp refusal when one active session reaches for another's agent-opened tab. */
export const CROSS_SESSION_HINT =
  "That tab belongs to another active session. Open your own instead: browser.openTab(url, {newTab: true}). For a different account: graft browsers launch <name>, then --browser <name>.";

/** A chat with no execute for this long no longer blocks its kept tabs from other sessions. */
export const OWNER_ACTIVE_MS = 5 * 60_000;

export interface TabAssociation {
  ownership: "borrowed" | "agent-created";
}

/** Chats that still own their tabs: a cell in flight, or seen within the activity window. */
export function activeOwnerChats(
  inFlight: ReadonlySet<string>,
  lastActive: ReadonlyMap<string, number>,
  now: number,
): Set<string> {
  const active = new Set(inFlight);
  for (const [chatId, at] of lastActive) if (now - at <= OWNER_ACTIVE_MS) active.add(chatId);
  return active;
}

/**
 * The other active session that opened this tab, when it did. A user tab (borrowed by anyone)
 * and a finished session's tab are not claimed here.
 */
export function foreignAgentOwner(
  associations: ReadonlyMap<string, ReadonlyMap<string, TabAssociation>>,
  active: ReadonlySet<string>,
  target: BrowserTargetKey,
  requester: string,
): string | undefined {
  const key = targetIdentity(target);
  for (const [owner, byTarget] of associations) {
    if (owner === requester) continue;
    const association = byTarget.get(key);
    if (association?.ownership === "agent-created" && active.has(owner)) return owner;
  }
  return undefined;
}
