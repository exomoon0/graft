// Close temporary agent tabs after a run; borrowed tabs are returned, and explicitly kept tabs
// become normal user tabs. Active handoffs and recordings keep their tab while in progress.
import {
  collapseAgentGroups,
  agentGroupsReady,
  isAgentGroupId,
  releaseAdoptedTabs,
  releaseAgentGroupTab,
} from "./native-browser-groups.js";
import { removeAgentCursor, tabRecording } from "./native-browser-cursor.js";
import { disableQuietTab } from "./native-browser-quiet.js";
import { controlOf } from "./native-browser-control.js";
import { currentInventoryTabs } from "./native-inventory-client.js";
import { onEngineInstall } from "./native-engine-install.js";
import { followReplacement } from "./native-browser-replaced.js";
import { spaceWindowIds } from "./native-browser-spaces.js";
import { setFetchTabOwner } from "./native-browser-fetch-tab.js";
import { setClosingTab } from "./evidence/dialogs.js";
import {
  forgetTabOwnership,
  isOwnedTab,
  tabOwnerChat,
  noteChatClosedTab,
  setTabOwnership,
  type ClosedTabReason,
} from "./native-browser-tab-ownership.js";
import {
  chatRunActive,
  reconnectBrowserSession,
  releaseStaleOwner,
} from "./native-browser-session.js";
import { parkIdleMinutes, parkTabWith, type ParkResult } from "./native-browser-park.js";

type Tracked = {
  touched: number;
  chatId?: string;
  seen?: boolean;
  url?: string;
  popup?: boolean;
  used?: boolean;
};
type Stats = { opened: number; closed: number; popups: number };

const STORAGE_KEY = "graft-agent-tab-cleanup";
const ALARM = "graft-agent-tab-cleanup";
/** Owned tabs untouched this long close themselves; the setting (idleTabMinutes) overrides it. */
export const DEFAULT_IDLE_MINUTES = 15;
const MAX_CHAT_TABS = 6;
// A tab used this recently is still part of the work (parallel reads, a page it will return to).
const BUSY_MS = 30_000;
// How long a group change leaves a recently used tab alone before it can be untracked. A parallel
// chat's grouping must not steal the owning chat's tab while that chat is still driving it.
const GROUP_UNTRACK_MS = 5 * 60_000;

const tracked = new Map<number, Tracked>();
const stats = new Map<string, Stats>();
const guarded = new Set<number>();
const keptForUser = new Set<number>();
const grouped = new Set<number>();
const closing = new Set<number>();
let restored: Promise<void> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

export function trackAgentTab(
  tabId: number,
  chatId?: string,
  options: { url?: string; popup?: boolean } = {},
): void {
  keptForUser.delete(tabId);
  tracked.set(tabId, {
    touched: Date.now(),
    ...(chatId ? { chatId } : {}),
    ...(options.url ? { url: options.url } : {}),
    ...(options.popup ? { popup: true } : {}),
  });
  // The agent opened this tab: the tidy-up may close it, and closing it really closes it.
  setTabOwnership(tabId, "owned", chatId);
  if (chatId) {
    const entry = stats.get(chatId) ?? { opened: 0, closed: 0, popups: 0 };
    entry.opened += 1;
    if (options.popup) entry.popups += 1;
    stats.set(chatId, entry);
  }
  save();
  if (chatId) void capChatTabs(chatId);
}

export function touchAgentTab(tabId: number): void {
  const entry = tracked.get(tabId);
  if (!entry) return;
  entry.touched = Date.now();
  save();
}

/**
 * A cell that timed out or was reset still opened tabs: keep them with its chat, so only the
 * normal end-of-run tidy closes them. Re-tracking also covers a reset that dropped the realm
 * before the open step's own bookkeeping ran. Borrowed tabs are never passed here.
 */
export function keepAgentTabs(
  chatId: string,
  targets: readonly { tabId: number; url?: string }[],
): void {
  let changed = false;
  for (const { tabId, url } of targets) {
    if (keptForUser.has(tabId)) continue;
    const entry = tracked.get(tabId);
    if (entry) {
      entry.chatId = chatId;
      entry.touched = Date.now();
    } else {
      tracked.set(tabId, {
        touched: Date.now(),
        chatId,
        ...(url ? { url } : {}),
      });
    }
    changed = true;
  }
  if (changed) save();
}

/**
 * The tabs a failed cell's steps opened, kept for its chat until the normal tidy. Only openTab
 * steps count: attachTab also returns a tab, but that tab is the user's or another chat's and the
 * tidy must never close it.
 */
export function keepStepsTabs(chatId: string, steps: readonly Record<string, unknown>[]): void {
  const targets = steps.flatMap((step) => {
    if ((step.action as { op?: unknown } | undefined)?.op !== "openTab") return [];
    const result = step.result as
      { kind?: unknown; tab?: { target?: { tabId?: unknown } } } | undefined;
    const tabId = result?.kind === "tab" ? result.tab?.target?.tabId : undefined;
    return typeof tabId === "number" ? [{ tabId }] : [];
  });
  keepAgentTabs(chatId, targets);
}

// Activations Graft causes itself (pairing a tab with the chat in Split View, working in front)
// fire the same Chrome event as the user's own clicks. They must not count as the user looking:
// a tab only Graft showed is still the agent's, grouped while kept and closed at the run's end.
const SELF_ACTIVATION_MS = 2_000;
const selfActivated = new Map<number, number>();
/** A tab Core opens in front activates before its id is known; suppress that first activation. */
let expectNextActivation = 0;

/** Graft is about to activate (or show in Split View) these tabs itself. */
export function expectAgentActivation(...tabIds: (number | undefined)[]): void {
  const now = Date.now();
  for (const id of tabIds) if (id !== undefined) selfActivated.set(id, now);
}

/** Called just before Core opens a chat tab for the user to watch. */
export function expectNextAgentActivation(): void {
  expectNextActivation = Date.now() + SELF_ACTIVATION_MS;
}

function activatedByGraft(tabId: number): boolean {
  if (expectNextActivation > Date.now()) {
    expectNextActivation = 0;
    return true;
  }
  const at = selfActivated.get(tabId);
  if (at === undefined) return false;
  if (Date.now() - at > SELF_ACTIVATION_MS) {
    selfActivated.delete(tabId);
    return false;
  }
  return true;
}

/** The user switched to the tab: they may want it after the run, so the run's tidy-up keeps it. */
function seeAgentTab(tabId: number): void {
  const entry = tracked.get(tabId);
  if (!entry || activatedByGraft(tabId)) return;
  entry.seen = true;
  entry.touched = Date.now();
  save();
}

export function forgetAgentTab(tabId: number): string | undefined {
  const entry = tracked.get(tabId);
  if (entry) {
    tracked.delete(tabId);
    save();
  }
  grouped.delete(tabId);
  return entry?.chatId;
}

/** page.keep() transfers both the tab and the right to close it back to the user. */
export async function keepAgentTabForUser(tabId: number): Promise<void> {
  await restore();
  keptForUser.add(tabId);
  forgetAgentTab(tabId);
  forgetTabOwnership(tabId);
  await releaseAgentGroupTab(tabId);
  void removeAgentCursor(tabId);
  await disableQuietTab(tabId);
}

/** Marks a tab as placed in an agent group, so a later move out of it can hand the tab to the user. */
export function markAgentTabGrouped(tabId: number): void {
  grouped.add(tabId);
}

/** Keep a tab open while a hand-off, recording or other user-visible work owns it. */
export function guardAgentTab(tabId: number, guard: boolean): void {
  if (guard) guarded.add(tabId);
  else guarded.delete(tabId);
}

/** True while the agent is closing this tab (its beforeunload is then accepted). */
export function isClosing(tabId: number): boolean {
  return closing.has(tabId);
}

export function isAgentTab(tabId: number): boolean {
  return tracked.has(tabId);
}

/** How long an owner with no cell in flight keeps its claim before another session may reclaim it. */
export const OWNER_STALE_MS = 5 * 60_000;

/**
 * Whether another session may take over this tab: its owner chat has no cell in flight and
 * nobody touched the tab within the stale window. A stopped worker's pooled tabs are exactly
 * this; a live chat's tab never is.
 */
export function foreignTabReclaimable(tabId: number, owner: string): boolean {
  if (chatRunActive(owner)) return false;
  const entry = tracked.get(tabId) ?? tracked.get(followReplacement(tabId));
  return entry !== undefined && Date.now() - entry.touched > OWNER_STALE_MS;
}

/** Releases a reclaimable foreign tab's stale claim; true when the claim was dropped. */
export function reclaimForeignTab(tabId: number, owner: string): boolean {
  if (!foreignTabReclaimable(tabId, owner)) return false;
  return releaseStaleOwner(tabId);
}

/** A tab the agent did not open: it may read and drive it, but closeTab only lets it go. */
export function borrowAgentTab(tabId: number): void {
  if (!tracked.has(tabId)) setTabOwnership(tabId, "borrowed");
}

/** A tab the agent opened. A user's tab, and a popup the page opened, are not. */
export function agentOpenedTab(tabId: number): boolean {
  const entry = tracked.get(tabId);
  return entry !== undefined && entry.popup !== true;
}

/** A list request must wait for session-storage state before it marks each tab's owner. */
export function ensureAgentTabsRestored(): Promise<void> {
  return restore();
}

/** Opened popups nobody touched, live only. */
export function unusedAgentTabs(chatId: string): { tabId: number; url: string }[] {
  return chatTabs(chatId)
    .filter(([, entry]) => entry.popup && !entry.used)
    .map(([tabId, entry]) => ({ tabId, url: entry.url ?? "" }));
}

/** Tabs this chat or session opened, for browser.tabs().mine. */
export function mineTabIds(chatId: string): number[] {
  return chatTabs(chatId).map(([tabId]) => tabId);
}

/**
 * Close one explicit tab. A tab the agent opened closes. A tab the agent borrowed (the user's, or
 * another session's) is only let go: the debugger is released, the group is left, and the user's
 * tab stays open. A tab in Split View is unsplit first only when it is really being closed, because
 * Chrome refuses to remove a paired tab cleanly. `anyChat` is the raw CDP surface's
 * Target.closeTarget: any agent tab closes there, whichever chat opened it.
 */
export async function closeChatTab(
  chatId: string,
  tabId: number,
  options: { anyChat?: boolean } = {},
): Promise<{ closed: number; detached?: boolean; note?: string }> {
  await restore();
  const ids = [...new Set([followReplacement(tabId), tabId])];
  const live: chrome.tabs.Tab[] = [];
  for (const id of ids) {
    const tab = await chrome.tabs.get(id).catch(() => undefined);
    if (tab) live.push(tab);
  }
  if (!live.length) {
    forgetAgentTab(tabId);
    throw new Error(`TARGET_LOST: tab ${tabId} is already closed`);
  }
  const owner = tabOwnerChat(tabId) ?? tracked.get(tabId)?.chatId;
  if (!options.anyChat && owner !== undefined && owner !== chatId) {
    // Another chat's tab: this chat only borrowed it. Leave it, and its owner's hold, untouched —
    // unless the owner is gone (no cell in flight, tab untouched past the stale window), in
    // which case the orphaned claim is released and the tab closes like any owned tab.
    if (!reclaimForeignTab(tabId, owner))
      return {
        closed: 0,
        detached: true,
        note: `tab ${tabId} belongs to another chat, so browser.closeTab let it go and left it open`,
      };
  }
  const agentTab = isOwnedTab(tabId, options.anyChat ? owner : chatId) || agentOpenedTab(tabId);
  if (!agentTab) {
    // Borrowed: hand it back, never close the user's tab.
    for (const tab of live) {
      const id = tab.id ?? tabId;
      await releaseForClose(id);
      await releaseAgentGroupTab(id);
      forgetAgentTab(id);
      forgetTabOwnership(id);
    }
    return {
      closed: 0,
      detached: true,
      note: `tab ${tabId} is the user's (borrowed), so browser.closeTab detached from it and left it open; use page.keep() to keep it without touching it`,
    };
  }
  let closedId = live[0]?.id ?? tabId;
  let closedUrl = live[0]?.url;
  for (const tab of live) {
    const id = tab.id ?? closedId;
    await unsplitForClose(tab, id);
    const gone = await removeVerified(id);
    if (!gone) throw new Error(`TAB_CLOSE_FAILED: Chrome did not close tab ${id}`);
    closedId = id;
    closedUrl = tab.url ?? closedUrl;
  }
  noteChatClosedTab(chatId, closedId, "closed by browser.closeTab", closedUrl);
  const count = stats.get(chatId) ?? { opened: 0, closed: 0, popups: 0 };
  count.closed += 1;
  stats.set(chatId, count);
  save();
  return { closed: closedId };
}

/**
 * The first remove runs with the debugger still attached, so a beforeunload the close raises
 * reaches the dialog handler (which accepts it for a closing tab). Chrome often ignores
 * tabs.remove while a debugger is attached, and a collapsed tab group can swallow the close, so a
 * tab still open after that detaches and leaves the group, then is removed again (twice at most).
 * The close counts only after the tab is gone.
 */
async function removeVerified(
  tabId: number,
  stillOwned: () => boolean = () => true,
): Promise<boolean> {
  // Marked before anything else, so a beforeunload raised by the close is accepted, not held.
  closing.add(tabId);
  await ungroupForClose(tabId);
  if (stillOwned() && (await removeAndCheck(tabId, ATTACHED_CLOSE_MS))) return true;
  for (let attempt = 0; attempt < 2 && stillOwned(); attempt++) {
    await releaseForClose(tabId);
    if (stillOwned() && (await removeAndCheck(tabId, 0))) return true;
  }
  closing.delete(tabId);
  return false;
}

/** How long a remove with the debugger attached may take to close the tab before the detach. */
const ATTACHED_CLOSE_MS = 600;

async function removeAndCheck(tabId: number, settleMs: number): Promise<boolean> {
  await chrome.tabs.remove(tabId).catch(() => undefined);
  const deadline = Date.now() + settleMs;
  for (;;) {
    if (!(await chrome.tabs.get(tabId).catch(() => undefined))) {
      forgetAgentTab(tabId);
      forgetTabOwnership(tabId);
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function ungroupForClose(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const groupId = tab?.groupId;
  if (typeof groupId === "number" && groupId >= 0)
    await chrome.tabs.ungroup?.(tabId).catch(() => undefined);
}

async function releaseForClose(tabId: number): Promise<void> {
  try {
    const session = await import("./native-browser-session.js");
    await session.reconnectBrowserSession(tabId);
  } catch {
    // The explicit detach below still runs.
  }
  await chrome.debugger?.detach?.({ tabId }).catch(() => undefined);
}

export async function unsplitForClose(
  tab: chrome.tabs.Tab,
  tabId: number,
  tabsApi: typeof chrome.tabs & { unsplit?: (id: number) => Promise<void> } = chrome.tabs,
): Promise<void> {
  const splitId = (tab as chrome.tabs.Tab & { splitViewId?: number }).splitViewId;
  if (splitId === undefined || splitId < 0) return;
  const tabs = tabsApi;
  if (!tabs.unsplit)
    throw new Error(`TAB_SPLIT: tab ${tabId} is in Split View; this Chrome cannot unsplit it`);
  try {
    await tabs.unsplit(splitId);
  } catch (error) {
    throw new Error(
      `TAB_SPLIT: could not unsplit tab ${tabId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The user's idle time (browser.settings idleTabMinutes); 0 means agent tabs never close by age. */
async function idleMinutes(): Promise<number> {
  const stored = (await chrome.storage.local.get(IDLE_KEY).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const minutes = Number(stored[IDLE_KEY] ?? DEFAULT_IDLE_MINUTES);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_IDLE_MINUTES;
}
const IDLE_KEY = "browserkit-idle-tab-minutes";

/**
 * browser.parkTab: discards one owned, idle background tab (its renderer and CPU go, the tab and
 * its URL stay). The next interaction revives it in the background. A borrowed tab, the active
 * tab or a pinned/audible/protected one is refused with a reason instead of guessed.
 */
export async function parkChatTab(
  chatId: string,
  tabId: number,
  options: { detach?: (id: number) => Promise<void> } = {},
): Promise<ParkResult> {
  await restore();
  const id = followReplacement(tabId);
  const owner = tabOwnerChat(tabId) ?? tracked.get(tabId)?.chatId;
  const owned =
    isOwnedTab(tabId, chatId) ||
    isOwnedTab(id, chatId) ||
    (agentOpenedTab(tabId) && (owner === undefined || owner === chatId));
  return parkTabWith(chrome.tabs, id, {
    owned,
    guarded: guarded.has(id) || guarded.has(tabId),
    closing: closing.has(id) || closing.has(tabId),
    detach: options.detach ?? reconnectBrowserSession,
  });
}

/**
 * Idle auto-park (browser.settings parkIdleMinutes, 0 disables it): parks owned background tabs
 * untouched for that many minutes, skipping popups, tabs in an active run, and guarded tabs.
 */
export async function parkIdleAgentTabs(
  options: { minutes?: number; now?: number; detach?: (id: number) => Promise<void> } = {},
): Promise<number[]> {
  await restore();
  const minutes = options.minutes ?? (await parkIdleMinutes());
  if (!Number.isFinite(minutes) || minutes <= 0) return [];
  const now = options.now ?? Date.now();
  const idleMs = minutes * 60_000;
  const parked: number[] = [];
  for (const [tabId, entry] of tracked) {
    if (entry.popup || closing.has(tabId) || guarded.has(tabId)) continue;
    if (now - entry.touched < idleMs) continue;
    if (entry.chatId && chatRunActive(entry.chatId)) continue;
    const id = followReplacement(tabId);
    const tab = await chrome.tabs.get(id).catch(() => undefined);
    if (!tab) continue;
    const owned = isOwnedTab(id, entry.chatId) || agentOpenedTab(tabId);
    const result = await parkTabWith(chrome.tabs, id, {
      owned,
      guarded: guarded.has(id) || guarded.has(tabId),
      closing: closing.has(id) || closing.has(tabId),
      now,
      idleMs,
      touchedAt: entry.touched,
      detach: options.detach ?? reconnectBrowserSession,
    });
    if (result.parked && !result.already) parked.push(tabId);
  }
  return parked;
}

export async function cleanupAgentTabs(options: { minutes?: number } = {}): Promise<number[]> {
  await restore();
  const idle = (options.minutes ?? DEFAULT_IDLE_MINUTES) * 60_000;
  const now = Date.now();
  const stale = [...tracked].filter(([, entry]) => now - entry.touched >= idle);
  const windows = spaceWindowIds();
  const tabs = await Promise.all(
    stale.map(([tabId]) => chrome.tabs.get(tabId).catch(() => undefined)),
  );
  const placed = (i: number) => {
    const tab = tabs[i];
    return !tab || isAgentGroupId(tab.groupId) || windows.has(tab.windowId);
  };
  // A tab outside any agent group (grouping off, or a profile Graft never grouped in) is still the
  // agent's while the user has not looked at it; without this every finished chat left one open.
  const loose = stale.filter((_, i) => !placed(i));
  return [
    ...(await closeTabs(
      stale.filter((_, i) => placed(i)),
      { keepSeen: false, reason: "closed after sitting idle" },
    )),
    ...(await closeTabs(loose, { keepSeen: true, reason: "closed after sitting idle" })),
  ];
}

/** After a chat finishes: close every unguarded temporary tab, including the last one. */
export async function tidyChatTabs(
  chatId: string,
  protectedTabIds: ReadonlySet<number> = new Set(),
): Promise<number[]> {
  await restore();
  await releaseAdoptedTabs(chatId);
  await keepHandoffTabs(chatId, protectedTabIds);
  const closed = await closeTabs(chatTabs(chatId), {
    keepSeen: false,
    finish: true,
    reason: "closed at the end of the run",
  });
  await collapseAgentGroups(chatId);
  return closed;
}

/** A daemon restarted: no chat's run survives, so tidy every tab a chat left behind. */
export async function tidyAllChatTabs(
  protectedTabIds: ReadonlySet<number> = new Set(),
): Promise<void> {
  await restore();
  const owners = new Set(
    [...tracked.values()].flatMap((entry) => (entry.chatId ? [entry.chatId] : [])),
  );
  for (const chatId of owners) await tidyChatTabs(chatId, protectedTabIds);
  await releaseAdoptedTabs();
}

/** A handoff is an explicit transfer to the user; even the idle sweep must not close it. */
async function keepHandoffTabs(chatId: string, remote: ReadonlySet<number>): Promise<void> {
  for (const [tabId] of chatTabs(chatId)) {
    if (remote.has(tabId) || remote.has(followReplacement(tabId)) || controlOf(tabId) === "user")
      await keepAgentTabForUser(tabId).catch(() => undefined);
  }
}

/** browser.reset(): close every tab this chat/session opened, except ones kept for the user. */
export async function resetChatTabs(
  chatId: string,
  protectedTabIds: ReadonlySet<number> = new Set(),
): Promise<{ closed: number[]; remaining: number }> {
  await restore();
  await keepHandoffTabs(chatId, protectedTabIds);
  const closed = await closeTabs(chatTabs(chatId), {
    keepSeen: false,
    all: true,
    reason: "closed by browser.reset",
  });
  await releaseAdoptedTabs(chatId);
  return { closed, remaining: chatTabs(chatId).length };
}

/**
 * Close the tabs a site opened by itself (popups, ad tabs) during this session's run. They are
 * parked while the run works, then let go; the agent's own tabs and kept tabs stay.
 */
export async function reapChatPopups(chatId: string, since = 0): Promise<number[]> {
  await restore();
  const popups = [...tracked].filter(
    ([, entry]) => entry.chatId === chatId && entry.popup === true && entry.touched >= since,
  );
  return closeTabs(popups, {
    keepSeen: false,
    all: true,
    reason: "closed as an unused popup",
  });
}

/** The one-line count every browser_code result ends with. */
export function agentTabSummary(chatId: string): {
  opened: number;
  closed: number;
  mine: number[];
  total: number;
  popups: number;
} {
  const entry = stats.get(chatId) ?? { opened: 0, closed: 0, popups: 0 };
  return {
    opened: entry.opened,
    closed: entry.closed,
    mine: chatTabs(chatId).map(([tabId]) => tabId),
    total: currentInventoryTabs().length,
    popups: entry.popups,
  };
}

/** During a run: past MAX_CHAT_TABS, close the chat's least recently used tabs. */
async function capChatTabs(chatId: string): Promise<number[]> {
  const now = Date.now();
  const extra = chatTabs(chatId)
    .slice(MAX_CHAT_TABS)
    .filter(([, entry]) => now - entry.touched >= BUSY_MS);
  return extra.length
    ? closeTabs(extra, { keepSeen: true, reason: "closed after sitting idle" })
    : [];
}

/** A chat's tracked tabs, most recently used first. */
function chatTabs(chatId: string): [number, Tracked][] {
  return [...tracked]
    .filter(([, entry]) => entry.chatId === chatId)
    .sort((a, b) => b[1].touched - a[1].touched);
}

async function closeTabs(
  entries: [number, Tracked][],
  options: { keepSeen: boolean; all?: boolean; finish?: boolean; reason?: ClosedTabReason },
): Promise<number[]> {
  const focused = await chrome.windows.getLastFocused().catch(() => undefined);
  const closed: number[] = [];
  const reason = options.reason ?? "closed at the end of the run";
  for (const [tabId, entry] of entries) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (
      !tab ||
      tab.pinned ||
      (options.finish && agentGroupsReady() && tab.groupId >= 0 && !isAgentGroupId(tab.groupId))
    ) {
      if (tab && options.finish) await releaseAgentGroupTab(tabId).catch(() => undefined);
      tracked.delete(tabId);
      forgetTabOwnership(tabId);
      continue;
    }
    if (!closable(tab, entry, focused, options)) continue;
    // Re-check ownership after Chrome answered: an explicit keep may have won the race.
    if (tracked.get(tabId) !== entry) continue;
    if (options.finish) await unsplitForClose(tab, tabId).catch(() => undefined);
    if (tracked.get(tabId) !== entry) continue;
    closing.add(tabId);
    const removed = options.finish
      ? await removeVerified(tabId, () => tracked.get(tabId) === entry)
      : await chrome.tabs.remove(tabId).then(
          () => true,
          () => false,
        );
    closing.delete(tabId);
    if (!removed) continue;
    forgetAgentTab(tabId);
    forgetTabOwnership(tabId);
    if (removed) {
      closed.push(tabId);
      noteChatClosedTab(entry.chatId, tabId, reason, tab.url ?? entry.url);
      const chatId = entry.chatId;
      if (chatId) {
        const count = stats.get(chatId) ?? { opened: 0, closed: 0, popups: 0 };
        count.closed += 1;
        stats.set(chatId, count);
      }
    }
  }
  save();
  return closed;
}

function closable(
  tab: chrome.tabs.Tab,
  entry: Tracked,
  focused: chrome.windows.Window | undefined,
  options: { keepSeen: boolean; all?: boolean; finish?: boolean },
): boolean {
  const id = tab.id ?? -1;
  if (closing.has(id) || guarded.has(id) || tabRecording(id) || controlOf(id) === "user")
    return false;
  if (!options.finish && tab.audible) return false;
  if (
    !options.finish &&
    !options.all &&
    tab.active &&
    tab.windowId === focused?.id &&
    focused?.focused
  )
    return false;
  return !(options.keepSeen && entry.seen);
}

function restore(): Promise<void> {
  restored ??= chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const raw = stored[STORAGE_KEY];
    const saved = (raw && typeof raw === "object" && "tabs" in raw ? raw.tabs : raw) as
      Record<string, Tracked> | undefined;
    for (const [tabId, entry] of Object.entries(saved ?? {})) {
      if (!tracked.has(Number(tabId))) tracked.set(Number(tabId), entry);
    }
    if (raw && typeof raw === "object" && "stats" in raw)
      for (const [chatId, entry] of Object.entries(raw.stats as Record<string, Stats>))
        if (!stats.has(chatId)) stats.set(chatId, entry);
  });
  return restored;
}

function save(): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void chrome.storage.local
      .set({
        [STORAGE_KEY]: { tabs: Object.fromEntries(tracked), stats: Object.fromEntries(stats) },
      })
      .catch(() => undefined);
  }, 500);
}

/** Apply the stored close and park policies at the next idle alarm. */
export async function reapIdleAgentTabs(): Promise<void> {
  const minutes = await idleMinutes();
  if (minutes > 0) await cleanupAgentTabs({ minutes });
  await parkIdleAgentTabs().catch(() => []);
}

onEngineInstall(() => {
  setFetchTabOwner(isAgentTab);
  setClosingTab(isClosing);
  chrome.runtime.onStartup.addListener(() => {
    tracked.clear();
    stats.clear();
    keptForUser.clear();
    void chrome.storage.local.remove(STORAGE_KEY);
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => seeAgentTab(tabId));
  chrome.tabs.onRemoved.addListener((tabId) => {
    const entry = tracked.get(tabId);
    if (entry && !closing.has(tabId) && entry.chatId) {
      const count = stats.get(entry.chatId) ?? { opened: 0, closed: 0, popups: 0 };
      count.closed += 1;
      stats.set(entry.chatId, count);
    }
    closing.delete(tabId);
    keptForUser.delete(tabId);
    forgetAgentTab(tabId);
    forgetTabOwnership(tabId);
  });
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    const entry = tracked.get(tabId);
    if (entry && tab.url) entry.url = tab.url;
    if (change.pinned) forgetAgentTab(tabId);
    if (change.groupId === undefined) return;
    // A parallel chat can regroup a tab it borrowed (Split View, its own agent group). That must
    // not strip the owning chat's tracking while it is still working in the tab: once untracked,
    // the tab is no longer "mine" and the end-of-run tidy loses the one tab it should keep. Only
    // forget on a group change once the tab has been idle long enough to be someone else's.
    const recentlyUsed = entry !== undefined && Date.now() - entry.touched < GROUP_UNTRACK_MS;
    if (change.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE && grouped.has(tabId)) {
      if (!recentlyUsed) forgetAgentTab(tabId);
      return;
    }
    if (
      !recentlyUsed &&
      change.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
      !grouped.has(tabId) &&
      !isAgentGroupId(change.groupId) &&
      agentGroupsReady()
    )
      forgetAgentTab(tabId);
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== ALARM) return;
    void reapIdleAgentTabs();
  });
  void chrome.alarms.create(ALARM, { periodInMinutes: 1 });
});
