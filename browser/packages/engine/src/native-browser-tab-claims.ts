// Foreign-claim checks and hand-over live apart from the tracking table (native-browser-tab-
// cleanup.ts) so the cleanup module stays within its size budget. The tracking module installs
// the small state adapter once at load.
import {
  forgetTabOwnership,
  moveTabOwnership,
  setTabOwnership,
  tabOwnerChat,
  transferTabOwnership,
} from "./native-browser-tab-ownership.js";
import { bindBrowserSession, chatRunActive, releaseStaleOwner } from "./native-browser-session.js";
import { followReplacement } from "./native-browser-replaced.js";

export interface ClaimEntry {
  chatId?: string;
  touched: number;
}
export interface ClaimState {
  lookup(tabId: number): ClaimEntry | undefined;
  /** Move the tracked entry (and its touched timestamp) to the new owner chat. */
  adopt(tabId: number, owner: string): void;
  /** Forget the tracked entry under both its old and replacement id. */
  drop(tabId: number): void;
  /** Move the tracker's live metadata when Chrome replaces a tab id. */
  replace?(removedTabId: number, addedTabId: number): void;
}
let state: ClaimState | undefined;

export function useClaimState(next: ClaimState): void {
  state = next;
}
function claims(): ClaimState {
  if (!state) throw new Error("INTERNAL: tab claim state is not installed");
  return state;
}

/** How long an owner with no cell in flight keeps its claim before another session may reclaim it. */
export const OWNER_STALE_MS = 5 * 60_000;

/**
 * Whether another session may take over this tab: its owner has no cell in flight and nobody
 * touched the tab within the stale window. A stopped worker's pooled tabs are exactly this.
 */
export function foreignTabReclaimable(tabId: number, owner: string): boolean {
  if (chatRunActive(owner)) return false;
  const entry = claims().lookup(tabId);
  if (!entry || (entry.chatId !== undefined && entry.chatId !== owner)) return false;
  return Date.now() - entry.touched > OWNER_STALE_MS;
}

function adoptForeignTab(tabId: number, owner: string, by: string): boolean {
  const liveId = followReplacement(tabId);
  const entry = claims().lookup(tabId);
  const owns = tabOwnerChat(tabId) === owner || tabOwnerChat(liveId) === owner;
  if (!entry || entry.chatId !== owner || !owns) return false;
  transferTabOwnership(tabId, owner, by) || transferTabOwnership(liveId, owner, by);
  setTabOwnership(liveId, "owned", by);
  claims().adopt(tabId, by);
  bindBrowserSession(liveId, by);
  return true;
}

/**
 * Releases a reclaimable foreign tab's stale claim; true when the claim was dropped. With `by`
 * the claim is handed to that chat instead, so its close/drive owns the tab it just took over.
 */
export function reclaimForeignTab(tabId: number, owner: string, by?: string): boolean {
  if (!foreignTabReclaimable(tabId, owner)) return false;
  const liveId = followReplacement(tabId);
  const entry = claims().lookup(tabId);
  const owns = tabOwnerChat(tabId) === owner || tabOwnerChat(liveId) === owner;
  const released = releaseStaleOwner(tabId);
  if (!released && !entry && !owns) return false;
  if (by) return entry && owns ? adoptForeignTab(tabId, owner, by) : false;
  forgetTabOwnership(tabId);
  if (liveId !== tabId) forgetTabOwnership(liveId);
  claims().drop(tabId);
  return true;
}

/** A live owner with no cell in flight: the next chat that writes takes over cleanly. */
export function transferForeignTab(tabId: number, owner: string, by: string): boolean {
  if (chatRunActive(owner)) return false;
  releaseStaleOwner(tabId);
  return adoptForeignTab(tabId, owner, by);
}

/** Chrome replaced a tab id: tracker metadata and ownership follow the live id. */
export function replaceAgentTab(removedTabId: number, addedTabId: number): void {
  if (removedTabId === addedTabId) return;
  claims().replace?.(removedTabId, addedTabId);
  moveTabOwnership(removedTabId, addedTabId);
}
