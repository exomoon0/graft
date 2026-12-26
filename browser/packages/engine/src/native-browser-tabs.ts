import {
  BrowserExecutorResultSchema,
  type BrowserExecutorRequest,
  type BrowserExecutorResult,
  type BrowserTargetKey,
} from "@browserkit/protocol";
import {
  currentFocusedWindowId,
  currentInventoryTabs,
  refreshInventoryTab,
} from "./native-inventory-client.js";
import { browserSessionHolder, chatRunActive } from "./native-browser-session.js";
import {
  ensureAgentTabsRestored,
  borrowAgentTab,
  mineTabIds,
  reclaimForeignTab,
  transferForeignTab,
} from "./native-browser-tab-cleanup.js";
import {
  drivablePage,
  restrictedPage,
  restrictedPageError,
  sameTarget,
} from "./native-browser-common.js";
import { controlOf } from "./native-browser-control.js";
import { shareTabWith, tabOwnerChat, tabSharedWith } from "./native-browser-tab-ownership.js";
import { handoffFor } from "./native-browser-handoff-state.js";
import { debuggerBlocked } from "./native-browser-attach-block.js";
import { ensureSpacesRestored, labelOf } from "./native-browser-spaces.js";

// Listing tabs as Chrome has them now. `mine` marks this session's tabs; every tab is listed and
// every agent may attach it, whoever opened it.
export async function listTabs(request: BrowserExecutorRequest): Promise<BrowserExecutorResult> {
  const step = request.step.op === "listTabs" ? request.step : undefined;
  const query = step?.query;
  await ensureAgentTabsRestored();
  await ensureSpacesRestored();
  await refreshActiveTabs();
  const mine = new Set(mineTabIds(request.chatId));
  const tabs = currentInventoryTabs()
    .filter((tab) => drivablePage(tab.url))
    .filter((tab) => !step?.mine || mine.has(tab.target.tabId));
  const filtered = query
    ? tabs.filter((tab) => `${tab.title} ${tab.url}`.toLowerCase().includes(query.toLowerCase()))
    : tabs;
  return BrowserExecutorResultSchema.parse({
    kind: "tabs",
    tabs: filtered.slice(0, 256).map((tab) => ({
      ...tab,
      mine: mine.has(tab.target.tabId),
      control: controlOf(tab.target.tabId),
      // The user's active tab is available to any chat, but a tab another chat is driving is
      // not: default-tab picks must not hand it over or start a cross-chat CDP wait.
      heldByOther: (() => {
        const holder = browserSessionHolder(tab.target.tabId);
        return (
          holder !== undefined &&
          holder !== request.chatId &&
          !tabSharedWith(tab.target.tabId, request.chatId)
        );
      })(),
      ...tabStatus(tab.target.tabId),
      ...(labelOf(request.chatId, tab.target.tabId)
        ? { label: labelOf(request.chatId, tab.target.tabId) }
        : {}),
    })),
    focusedWindowId: currentFocusedWindowId(),
  });
}

/** A pending hand-off and a blocked debugger, as optional tab fields. */
export function tabStatus(tabId: number): {
  handoff?: { message: string; startedAt: number };
  detached?: string;
} {
  const handoff = handoffFor(tabId);
  const detached = debuggerBlocked(tabId);
  return {
    ...(handoff
      ? {
          handoff: {
            message: handoff.message,
            startedAt: handoff.startedAt,
            ...(handoff.kind ? { kind: handoff.kind } : {}),
            ...(handoff.chatId ? { chatId: handoff.chatId } : {}),
            ...(handoff.order ? { order: handoff.order } : {}),
            ...(handoff.previousTotal ? { previousTotal: handoff.previousTotal } : {}),
            ...(handoff.actionLabel ? { actionLabel: handoff.actionLabel } : {}),
            ...(handoff.expectedAccount ? { expectedAccount: handoff.expectedAccount } : {}),
            ...(handoff.confirmation ? { confirmation: handoff.confirmation } : {}),
            ...(handoff.expectedUrl ? { expectedUrl: handoff.expectedUrl } : {}),
            ...(handoff.expectedOrigin ? { expectedOrigin: handoff.expectedOrigin } : {}),
          },
        }
      : {}),
    ...(detached ? { detached } : {}),
  };
}

// Chrome only reports activation for a focused window, so a tab opened in a background or
// headless window can sit in the inventory as inactive. Ask each window which tab is active at
// list time, so browser.tabs() and browser.activeTab() both describe Chrome as it is now.
// The refresh is bounded: the inventory chain is shared by every chat and every tab change, and a
// busy renderer can keep it queued. browser.tabs() is an engine-wide read; it must never sit 50 s
// behind one tab's inventory (or CDP) work. The queued refresh still runs, just not on this call.
const ACTIVE_REFRESH_MS = 2000;
async function refreshActiveTabs(): Promise<void> {
  const windowIds = [...new Set(currentInventoryTabs().map((tab) => tab.windowId))];
  await Promise.all(
    windowIds.map(async (windowId) => {
      const [live] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
      if (live?.id !== undefined) await refreshInventoryTab(live.id, ACTIVE_REFRESH_MS);
    }),
  );
}

/**
 * The refusal for reaching ambiently into another active session's agent-opened tab. A chat
 * that took the tab explicitly (attachTab, an ability replay's caller tab) is exempt: it was
 * named on purpose, and its writes queue per tab like the owner's.
 */
export async function assertNotForeignTab(tabId: number, chatId: string): Promise<void> {
  await ensureAgentTabsRestored();
  const owner = tabOwnerChat(tabId);
  if (!owner || owner === chatId || tabSharedWith(tabId, chatId)) return;
  const holder = browserSessionHolder(tabId);
  const active = chatRunActive(owner) || holder === owner;
  if (active) {
    // An orphaned claim (the owning session died between calls: no cell in flight, tab long
    // untouched) is handed over, not honoured — the tab is reclaimable like a finished session's.
    if (reclaimForeignTab(tabId, owner, chatId)) return;
    throw new Error(
      "CLAIM_CONFLICT: that tab belongs to another active session; open your own instead: browser.openTab(url, {newTab: true}). For a different account: graft browsers launch <name>, then --browser <name>.",
    );
  }
  // The owner has no cell in flight and its debugger is detached: after a pause another chat may
  // take the tab over, with ownership and tracking moved so the tab is really its own.
  if (transferForeignTab(tabId, owner, chatId)) return;
  throw new Error(
    "CLAIM_CONFLICT: that tab belongs to another active session; open your own instead: browser.openTab(url, {newTab: true}). For a different account: graft browsers launch <name>, then --browser <name>.",
  );
}

// Attach is the explicit opt-in sharing primitive: it gives this chat that same tab (no
// copy), ownership stays with whoever opened it, and this chat is recorded as an explicit
// share so its steps queue per tab alongside the owner's. Ambient reuse never goes through here.
export function attachTab(target: BrowserTargetKey, chatId?: string): BrowserExecutorResult {
  const tab = currentInventoryTabs().find((known) => sameTarget(known.target, target));
  if (!tab) throw new Error("TARGET_LOST");
  if (!drivablePage(tab.url)) {
    if (restrictedPage(tab.url)) throw restrictedPageError(tab.url);
    throw new Error("TARGET_LOST");
  }
  if (chatId !== undefined) shareTabWith(tab.target.tabId, chatId);
  borrowAgentTab(tab.target.tabId);
  return BrowserExecutorResultSchema.parse({ kind: "tab", tab });
}

/** Whether the tab still exists on a page the agent can drive. */
export async function isLivePage(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  return Boolean(tab?.url && drivablePage(tab.url));
}

/** A readable host for a tab caption. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www./, "");
  } catch {
    return "page";
  }
}
