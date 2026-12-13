import { onEngineInstall } from "./native-engine-install.js";
import { currentFocusedWindowId } from "./native-inventory-client.js";
import { releaseBrowserSessions } from "./native-browser-session.js";
import { forgetAgentTab, mineTabIds } from "./native-browser-tab-cleanup.js";
import { controlOf, handoffActive } from "./native-browser-control.js";
import { ownerTitle } from "./native-browser-owner.js";

// A session's tabs live either in the user's window (an interactive chat) or in one window of
// their own (sweeps, jobs, outside clients), created behind the user's window and kept normal so
// Chrome still paints it. A session also keeps stable labels (p1, p2…) so a tab can be named
// after its id changed, and can finish by keeping a few tabs and closing the rest.

export type SpaceKind = "window" | "tabs";
interface LabelRecord {
  label: string;
  tabId: number;
  url: string;
}
interface SpaceRecord {
  chatId: string;
  space: SpaceKind;
  windowId?: number;
  labels: LabelRecord[];
  createdAt: number;
  updatedAt: number;
}
const STORAGE_KEY = "browserkit-spaces";
const LABEL_DAYS = 7;
const spaces = new Map<string, SpaceRecord>();
let restored: Promise<void> | undefined;

// Labels survive a browser restart (chrome.storage.session does not): the tab id is re-bound by
// URL. Window ids belong to this run only and are never written to local storage.
export function ensureSpacesRestored(): Promise<void> {
  restored ??=
    Promise.all([
      chrome.storage?.local?.get(STORAGE_KEY).catch(() => ({})),
      chrome.storage?.session?.get(STORAGE_KEY).catch(() => ({})),
    ]).then(([local, session]) => {
      const localStored = (local as Record<string, unknown>)[STORAGE_KEY] as
        Partial<SpaceRecord>[] | undefined;
      const sessionStored = (session as Record<string, unknown>)[STORAGE_KEY] as
        Partial<SpaceRecord>[] | undefined;
      const stored = [...(localStored ?? []), ...(sessionStored ?? [])];
      const cutoff = Date.now() - LABEL_DAYS * 24 * 60 * 60 * 1000;
      for (const saved of stored) {
        if (!saved.chatId || !Array.isArray(saved.labels)) continue;
        if ((saved.updatedAt ?? saved.createdAt ?? 0) < cutoff) continue;
        const record = spaces.get(saved.chatId) ?? {
          chatId: saved.chatId,
          space: saved.space ?? ("tabs" as const),
          ...(saved.windowId !== undefined ? { windowId: saved.windowId } : {}),
          labels: [],
          createdAt: saved.updatedAt ?? Date.now(),
          updatedAt: saved.updatedAt ?? Date.now(),
        };
        if (saved.windowId !== undefined) {
          record.space = saved.space ?? record.space;
          record.windowId = saved.windowId;
        }
        for (const label of saved.labels)
          if (!record.labels.some((entry) => entry.label === label.label))
            record.labels.push({ label: label.label, tabId: label.tabId, url: label.url });
        spaces.set(saved.chatId, record);
      }
      save();
    }) ?? Promise.resolve();
  return restored;
}

function save(): void {
  const cutoff = Date.now() - LABEL_DAYS * 24 * 60 * 60 * 1000;
  const records: { chatId: string; labels: LabelRecord[]; updatedAt: number }[] = [];
  for (const [chatId, record] of spaces)
    if (record.updatedAt >= cutoff && record.labels.length)
      records.push({ chatId, labels: record.labels, updatedAt: record.updatedAt });
    else if (record.updatedAt < cutoff) spaces.delete(chatId);
  if (chrome.storage?.local)
    void chrome.storage.local.set({ [STORAGE_KEY]: records }).catch(() => undefined);
}

/** The background windows agents work in (their tabs are fair game for idle cleanup). */
export function spaceWindowIds(): Set<number> {
  return new Set(
    [...spaces.values()].flatMap((r) => (r.windowId !== undefined ? [r.windowId] : [])),
  );
}

/** The chat's own window, as recorded (it may have closed since). */
export function knownSpaceWindow(chatId: string): number | undefined {
  return spaces.get(chatId)?.windowId;
}

/**
 * Which existing normal window a new tab belongs in: the focused one when it is still open,
 * else a focused window, else the first normal window. Never a new window: callers that must
 * not spawn one (the CDP endpoint's newTab) place the tab here, or omit the window entirely
 * and let Chrome choose, rather than calling spaceWindow().
 */
export function pickExistingWindowId(
  windows: readonly {
    id?: number | undefined;
    focused?: boolean | undefined;
    type?: string | undefined;
  }[],
  focusedId?: number,
): number | undefined {
  const normal = windows.filter(
    (window) => window.id !== undefined && (window.type === undefined || window.type === "normal"),
  );
  if (focusedId !== undefined) {
    const focused = normal.find((window) => window.id === focusedId);
    if (focused) return focused.id;
  }
  return normal.find((window) => window.focused)?.id ?? normal[0]?.id;
}

/** The user's existing window for a tab that must not spawn a window of its own. */
export async function existingUserWindowId(): Promise<number | undefined> {
  const windows = await chrome.windows.getAll({ populate: false }).catch(() => []);
  return pickExistingWindowId(windows, currentFocusedWindowId());
}

export function spaceOf(chatId: string): SpaceKind | undefined {
  return spaces.get(chatId)?.space;
}

export function noteSpace(chatId: string, space: SpaceKind, windowId?: number): void {
  const record = spaces.get(chatId) ?? {
    chatId,
    space,
    labels: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  record.space = space;
  record.updatedAt = Date.now();
  if (space === "tabs") delete record.windowId;
  else if (windowId !== undefined) record.windowId = windowId;
  spaces.set(chatId, record);
  save();
  notifySpaces();
}

export function touchSpace(chatId: string): void {
  const record = spaces.get(chatId);
  if (!record) return;
  record.updatedAt = Date.now();
  save();
}

async function notifySpaces(): Promise<void> {
  const spaces = await listSpaces().catch(() => []);
  void chrome.runtime.sendMessage({ kind: "browserkit.spaces", spaces }).catch(() => undefined);
}

/** One window per session, reused; created behind the user's window and never minimized. */
export async function spaceWindow(
  chatId: string,
): Promise<{ windowId: number; freshTabId?: number }> {
  await ensureSpacesRestored();
  const record = spaces.get(chatId);
  const existing = record?.windowId;
  if (existing !== undefined) {
    const window = await chrome.windows.get(existing).catch(() => undefined);
    if (window) return { windowId: existing };
  }
  const userWindow = currentFocusedWindowId();
  // As big as the user's own window (at least 1280×900): the side panel can take a quarter of a
  // 1280 window, and sites lay out a 1028px page as a tablet (search collapsed behind a button).
  const size =
    userWindow !== undefined
      ? await chrome.windows.get(userWindow).catch(() => undefined)
      : undefined;
  const open = (width: number, height: number) =>
    chrome.windows.create({
      url: "about:blank",
      focused: false,
      type: "normal",
      state: "normal",
      width,
      height,
    });
  // Chrome refuses a window mostly off its screen (a small or headless one): then the plain size.
  const created = await open(
    Math.max(1280, size?.width ?? 0),
    Math.max(900, size?.height ?? 0),
  ).catch(() => open(1280, 900));
  if (!created?.id) throw new Error("TARGET_LOST");
  noteSpace(chatId, "window", created.id);
  // Never refocus the user's window here: windows.update({focused:true}) activates the whole
  // browser app, so a background space would steal the screen from whatever app is in front.
  // The new window opens unfocused (above) and the user's window keeps whatever focus it had.
  const freshTabId = created.tabs?.[0]?.id;
  return { windowId: created.id, ...(freshTabId !== undefined ? { freshTabId } : {}) };
}

/** A stable label for a tab in this session; the same URL keeps its label after a restart. */
export function noteLabel(chatId: string, tabId: number, url: string): string {
  const record = spaces.get(chatId);
  if (!record) return "";
  record.updatedAt = Date.now();
  const byId = record.labels.find((entry) => entry.tabId === tabId);
  if (byId) {
    byId.url = url;
    save();
    return byId.label;
  }
  const byUrl = record.labels.find((entry) => entry.url === url);
  if (byUrl) {
    byUrl.tabId = tabId;
    save();
    return byUrl.label;
  }
  const used = new Set(record.labels.map((entry) => Number(entry.label.slice(1))));
  let next = 1;
  while (used.has(next)) next += 1;
  const label = `p${next}`;
  record.labels.push({ label, tabId, url });
  save();
  return label;
}

export function labelOf(chatId: string, tabId: number): string | undefined {
  return spaces.get(chatId)?.labels.find((entry) => entry.tabId === tabId)?.label;
}

/** A label as a tab id, re-bound by URL when Chrome restarted and ids changed. */
export async function resolveLabel(
  chatId: string,
  label: string,
): Promise<{ tabId: number; url?: string } | undefined> {
  await ensureSpacesRestored();
  const record = spaces.get(chatId);
  const entry = record?.labels.find((item) => item.label === label);
  if (!record || !entry) return undefined;
  const live = await chrome.tabs.get(entry.tabId).catch(() => undefined);
  if (live && (!entry.url || live.url === entry.url))
    return { tabId: entry.tabId, ...(live.url ? { url: live.url } : {}) };
  const candidates = await Promise.all(
    mineTabIds(chatId).map((tabId) => chrome.tabs.get(tabId).catch(() => undefined)),
  );
  const found = candidates.find((tab) => tab?.id !== undefined && tab.url === entry.url);
  if (!found?.id) return undefined;
  entry.tabId = found.id;
  record.updatedAt = Date.now();
  save();
  return { tabId: found.id, ...(found.url ? { url: found.url } : {}) };
}

export interface SpaceSummary {
  chatId: string;
  space: SpaceKind;
  windowId?: number;
  title: string;
  tabs: number;
  labels: string[];
  status: "running" | "waiting" | "user" | "idle";
  lastActiveAt: number;
}

export async function listSpaces(): Promise<SpaceSummary[]> {
  await ensureSpacesRestored();
  return [...spaces.values()].map((record) => {
    const tabs = mineTabIds(record.chatId);
    const status = tabs.some((tabId) => controlOf(tabId) === "user")
      ? ("user" as const)
      : tabs.some((tabId) => handoffActive(tabId))
        ? ("waiting" as const)
        : tabs.length
          ? ("running" as const)
          : ("idle" as const);
    return {
      chatId: record.chatId,
      space: record.space,
      ...(record.windowId !== undefined ? { windowId: record.windowId } : {}),
      title: ownerTitle(record.chatId) ?? record.chatId,
      tabs: tabs.length,
      labels: record.labels.map((entry) => entry.label),
      status,
      lastActiveAt: record.updatedAt,
    };
  });
}

/** Ends a session: keep the named tabs (moved to the user's window), close the rest. */
export async function finishSpace(
  chatId: string,
  keep: string[] = [],
): Promise<{ kept: number; closed: number }> {
  await ensureSpacesRestored();
  const record = spaces.get(chatId);
  const keepIds = new Set<number>();
  for (const name of keep) {
    const resolved = await resolveLabel(chatId, name);
    const tabId = resolved?.tabId ?? (/^\d+$/.test(name) ? Number(name) : undefined);
    if (tabId !== undefined) keepIds.add(tabId);
  }
  const all = new Set(mineTabIds(chatId));
  if (record?.windowId !== undefined) {
    const window = await chrome.tabs.query({ windowId: record.windowId }).catch(() => []);
    for (const tab of window) if (tab.id !== undefined) all.add(tab.id);
  }
  const target = currentFocusedWindowId();
  let kept = 0;
  let closed = 0;
  for (const tabId of all) {
    if (keepIds.has(tabId)) {
      if (target !== undefined && (await chrome.tabs.get(tabId).catch(() => undefined))) {
        await chrome.tabs.move(tabId, { windowId: target, index: -1 }).catch(() => undefined);
        kept += 1;
      }
      forgetAgentTab(tabId);
      continue;
    }
    const gone = await chrome.tabs.remove(tabId).then(
      () => true,
      () => false,
    );
    if (gone) closed += 1;
    forgetAgentTab(tabId);
  }
  await releaseBrowserSessions(chatId, true);
  spaces.delete(chatId);
  save();
  notifySpaces();
  return { kept, closed };
}

/** Hands the whole space to the user: the agent stops, every tab stays where it is. */
export async function claimSpace(chatId: string): Promise<{ tabs: number }> {
  await ensureSpacesRestored();
  const tabs = mineTabIds(chatId);
  for (const tabId of tabs) forgetAgentTab(tabId);
  await releaseBrowserSessions(chatId, true);
  spaces.delete(chatId);
  save();
  notifySpaces();
  return { tabs: tabs.length };
}

async function closeIdleWindows(): Promise<void> {
  await ensureSpacesRestored();
  const now = Date.now();
  for (const [chatId, record] of spaces) {
    if (record.space !== "window" || now - record.updatedAt < 10 * 60_000) continue;
    await finishSpace(chatId, []).catch(() => undefined);
  }
}

onEngineInstall(() => {
  chrome.alarms.create("browserkit-spaces-idle", { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== "browserkit-spaces-idle") return;
    void closeIdleWindows();
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    let changed = false;
    for (const record of spaces.values()) {
      const before = record.labels.length;
      record.labels = record.labels.filter((entry) => entry.tabId !== tabId);
      if (record.labels.length !== before) changed = true;
    }
    if (changed) save();
  });
  // The host's own pages (a home screen) ask for the current spaces; changes are broadcast.
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if ((message as { kind?: unknown })?.kind !== "browserkit.spaces.get") return;
    if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return;
    void listSpaces()
      .then((list) => respond({ spaces: list }))
      .catch(() => respond({ spaces: [] }));
    return true;
  });
  void ensureSpacesRestored();
});
