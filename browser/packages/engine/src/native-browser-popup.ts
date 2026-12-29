import { BrowserPopupSchema, type BrowserTab } from "@browserkit/protocol";
import { currentInventoryTabs, refreshInventoryTab } from "./native-inventory-client.js";
import {
  browserSessionOwner,
  bindBrowserSession,
  restoreBrowserSessionOwners,
} from "./native-browser-session.js";
import { publishBrowserEvent } from "./native-browser-events.js";
import { engineConfig } from "./engine-config.js";
import { ungroupAgentIntruder } from "./native-browser-groups.js";
import { trackAgentTab } from "./native-browser-tab-cleanup.js";
import { isQuietTab } from "./native-browser-quiet.js";
import { onEngineInstall } from "./native-engine-install.js";
import { noteReceiptPopup } from "./native-browser-receipts.js";
import {
  childKind,
  focusAfterClose,
  isFollowable,
  returnsToParent,
  type ChildKind,
} from "./native-browser-child-follow.js";
import { originAllowed } from "./native-browser-tab-locks.js";

/**
 * Pure CDP `Document`-stage popup auto-attach decision: checks whether a newly created popup
 * target is within the opener's `allowedOrigins` before document scripts execute.
 */
export function shouldAutoAttachPopupAtDocumentStage(
  popupUrl: string,
  openerAllowedOrigins?: readonly string[],
): { attach: boolean; reason?: string } {
  if (!openerAllowedOrigins?.length) return { attach: true };
  if (originAllowed(popupUrl, openerAllowedOrigins)) return { attach: true };
  return {
    attach: false,
    reason: `TAB_ORIGIN_BLOCKED: popup target ${popupUrl || "(empty)"} is outside opener allowedOrigins`,
  };
}
const children = new Map<number, Set<number>>();
const active = new Map<number, number>(),
  previous = new Map<number, number>();
const handled = new Set<number>();
// A child's parent, and the child a parent's flow is currently following: one followed child per
// parent, so "the popup this flow opened" is never ambiguous.
const parents = new Map<number, number>();
const followed = new Map<number, number>();
const kinds = new Map<number, ChildKind>();
let socket: WebSocket | undefined;
export function installBrowserPopupGuard(connection: WebSocket): void {
  socket = connection;
  void restoreBrowserSessionOwners();
  void chrome.tabs.query({ active: true }).then((tabs) => {
    for (const tab of tabs) if (tab.id !== undefined) active.set(tab.windowId, tab.id);
  });
}
export async function browserPopups(tabId: number): Promise<BrowserTab[]> {
  const tabs = await Promise.all(
    [...(children.get(tabId) ?? [])].map((id) => refreshInventoryTab(id)),
  );
  return tabs.filter((tab): tab is BrowserTab => Boolean(tab));
}

/** The child tab this flow is following for `parentId`, while it is still open. */
export function followedChildTab(parentId: number): number | undefined {
  return followed.get(parentId);
}

/** Stops following a child without touching the tab; the flow stays on its parent. */
export function stopFollowingChild(parentId: number): void {
  followed.delete(parentId);
}

onEngineInstall(() => {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const old = active.get(windowId);
    if (old !== undefined && old !== tabId) previous.set(windowId, old);
    active.set(windowId, tabId);
  });
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id === undefined) return;
    // Chrome carries a group over to a new tab opened from a grouped tab, in places we do not
    // control (a link, window.open, the new-tab page). Only a tab the agent claimed stays in
    // its group; everything else is taken back out, and the user's own groups are untouched.
    void ungroupAgentIntruder(tab.id);
    if (isNewTabPage(tab) || !(tab.pendingUrl ?? tab.url ?? "")) return;
    if (tab.openerTabId !== undefined) void adopt(tab.id, tab.openerTabId);
  });
  chrome.webNavigation.onCreatedNavigationTarget.addListener(
    (event) => void adopt(event.tabId, event.sourceTabId),
  );
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0 || !parents.has(details.tabId)) return;
    void returnedHome(details.tabId, details.url);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    const parent = parents.get(tabId);
    parents.delete(tabId);
    kinds.delete(tabId);
    children.delete(tabId);
    handled.delete(tabId);
    for (const set of children.values()) set.delete(tabId);
    if (parent !== undefined) void childClosed(tabId, parent);
  });
});
function isNewTabPage(tab: chrome.tabs.Tab): boolean {
  const url = tab.pendingUrl ?? tab.url ?? "";
  return (
    /^(?:chrome|edge|brave|vivaldi|opera):\/\/newtab/i.test(url) ||
    url === "about:newtab" ||
    url.startsWith("chrome-search://local-ntp")
  );
}

async function adopt(tabId: number, openerId: number): Promise<void> {
  try {
    const owner = browserSessionOwner(openerId);
    const connection = socket;
    if (!owner || handled.has(tabId) || !connection || connection.readyState !== WebSocket.OPEN)
      return;
    handled.add(tabId);
    const tab = await chrome.tabs.get(tabId);
    // Quiet work never lets a page open a tab of its own, not even parked.
    if (isQuietTab(openerId)) {
      await chrome.tabs.remove(tabId).catch(() => undefined);
      return;
    }
    await restoreForeground(tab, tabId, openerId);
    const set = children.get(openerId) ?? new Set<number>();
    set.add(tabId);
    children.set(openerId, set);
    parents.set(tabId, openerId);
    bindBrowserSession(tabId, owner);
    // A popup is tracked and parked for its opener, but it is not the agent's own tab: it never
    // joins the agent group, even when Chrome copied the opener's group onto it.
    trackAgentTab(tabId, owner, { popup: true, url: tab.url ?? "" });
    noteReceiptPopup(openerId, tabId, tab.url || tab.pendingUrl || "");
    await ungroupAgentIntruder(tabId);
    const parentUrl = (await chrome.tabs.get(openerId).catch(() => undefined))?.url ?? "";
    const kind = childKind(tab.url || tab.pendingUrl || "", parentUrl);
    if (kind) {
      kinds.set(tabId, kind);
      if (isFollowable(tab.url || tab.pendingUrl || "", parentUrl)) followed.set(openerId, tabId);
    }
    publishBrowserEvent(openerId, "popup", {
      tabId,
      openerId,
      ...(kind ? { childKind: kind, following: followed.get(openerId) === tabId } : {}),
    });
    await publishPopup(tabId, openerId, owner, connection);
  } catch {
    /* A popup can disappear before adoption finishes. */
  }
}
async function publishPopup(
  tabId: number,
  openerId: number,
  chatId: string,
  connection: WebSocket,
): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (connection.readyState !== WebSocket.OPEN) return;
    const tab = await refreshInventoryTab(tabId);
    const opener = currentInventoryTabs().find((item) => item.target.tabId === openerId);
    if (tab && opener && /^https?:/.test(tab.url)) {
      connection.send(
        JSON.stringify(
          BrowserPopupSchema.parse({ kind: "browser.popup", chatId, opener: opener.target, tab }),
        ),
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function restoreForeground(
  tab: chrome.tabs.Tab,
  tabId: number,
  openerId: number,
): Promise<void> {
  // With the agent working in front (a setting), its popups stay in front too.
  if (await engineConfig.agentInFront().catch(() => false)) return;
  const foreground = active.get(tab.windowId);
  const userTab = foreground === tabId ? previous.get(tab.windowId) : foreground;
  if (tab.active) {
    // Park it: the opener (or whatever the user was on) stays in front, never a popunder.
    const keep = userTab !== undefined && userTab !== tabId ? userTab : openerId;
    if (keep !== tabId) {
      const current = await chrome.tabs.query({ windowId: tab.windowId, active: true });
      if (current[0]?.id === tabId)
        await chrome.tabs.update(keep, { active: true }).catch(() => undefined);
    }
  }
}

/** The followed child closed: give the flow's binding (and the front) back to its parent. */
async function childClosed(tabId: number, parentId: number): Promise<void> {
  const wasFollowed = followed.get(parentId) === tabId;
  if (!wasFollowed) return;
  followed.delete(parentId);
  const parent = await chrome.tabs.get(parentId).catch(() => undefined);
  if (!parent) return;
  const owner = browserSessionOwner(parentId);
  if (owner) bindBrowserSession(parentId, owner);
  const target = focusAfterClose({
    closedTabId: tabId,
    parentTabId: parentId,
    followedChildId: tabId,
    activeTabId: active.get(parent.windowId),
  });
  if (target === "parent")
    await chrome.tabs.update(parentId, { active: true }).catch(() => undefined);
  publishBrowserEvent(parentId, "popup.closed", { tabId, openerId: parentId, resumed: true });
}

/** A child landed back on the parent's own site: the flow is home, so follow the parent again. */
async function returnedHome(tabId: number, url: string): Promise<void> {
  const parentId = parents.get(tabId);
  if (parentId === undefined || followed.get(parentId) !== tabId) return;
  const parent = await chrome.tabs.get(parentId).catch(() => undefined);
  if (!parent || !returnsToParent(url, parent.url ?? "")) return;
  followed.delete(parentId);
  const owner = browserSessionOwner(parentId);
  if (owner) bindBrowserSession(parentId, owner);
  await chrome.tabs.update(parentId, { active: true }).catch(() => undefined);
  publishBrowserEvent(parentId, "popup.returned", {
    tabId,
    openerId: parentId,
    url,
    childKind: kinds.get(tabId) ?? "same-site",
  });
}
