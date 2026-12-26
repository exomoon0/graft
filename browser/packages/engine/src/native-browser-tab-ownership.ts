// Whose tab is it? A tab the agent opened is owned by the chat that opened it: the tidy-up may close it, and closing it closes
// it. A tab the user already had (attached, or acted on in place) is borrowed: the agent may read
// and drive it, but closing it only lets go — the user's tab stays open. Every close that the
// agent does make is explained once, so the model can say why a tab it was using went away.

export type TabOwnership = "owned" | "borrowed";

export type ClosedTabReason =
  | "closed by browser.closeTab"
  | "closed at the end of the run"
  | "closed after sitting idle"
  | "closed as an unused popup"
  | "closed by browser.reset";

export interface ClosedTabNote {
  tabId: number;
  url?: string;
  reason: ClosedTabReason;
  at: number;
}

/** A tab's ownership and, for an owned tab, the chat that opened it: only that chat owns it. */
const ownership = new Map<number, { kind: TabOwnership; chatId?: string }>();
const closed = new Map<string, ClosedTabNote[]>();
/** Explicit shares: chats that took this tab on purpose (attachTab, an ability replay binding
 * its caller's tab). Sharing never moves ownership — the opener still owns the tab and its
 * tidy-up — it only lets the named chat drive the same tab. Ambient paths never add a share. */
const sharedWith = new Map<number, Set<string>>();

const STORAGE_KEY = "graft-tab-ownership-state";
let restored: Promise<void> | undefined;
let loaded = false;
let writes: Promise<unknown> = Promise.resolve();

type StorageArea = {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};
function storage(): StorageArea | undefined {
  return (globalThis as { chrome?: { storage?: { session?: StorageArea } } }).chrome?.storage
    ?.session;
}

/**
 * Loads ownership and explicit shares kept before a service worker restart. Merging never
 * overwrites an entry created since; a missing/corrupt record leaves an empty map.
 */
export function restoreTabOwnershipState(): Promise<void> {
  if (loaded) return Promise.resolve();
  restored ??= (async () => {
    const saved = await storage()
      ?.get(STORAGE_KEY)
      .catch(() => undefined);
    const raw = saved?.[STORAGE_KEY] as
      | {
          entries?: Record<string, { kind?: unknown; chatId?: unknown }>;
          shares?: Record<string, unknown>;
        }
      | undefined;
    for (const [tabId, value] of Object.entries(raw?.entries ?? {})) {
      const id = Number(tabId);
      if (!Number.isSafeInteger(id) || id < 0 || ownership.has(id) || !value) continue;
      if (value.kind !== "owned" && value.kind !== "borrowed") continue;
      ownership.set(id, {
        kind: value.kind,
        ...(typeof value.chatId === "string" && value.chatId ? { chatId: value.chatId } : {}),
      });
    }
    for (const [tabId, value] of Object.entries(raw?.shares ?? {})) {
      const id = Number(tabId);
      if (!Number.isSafeInteger(id) || id < 0 || !Array.isArray(value)) continue;
      const chats = sharedWith.get(id) ?? new Set<string>();
      for (const chat of value) if (typeof chat === "string" && chat) chats.add(chat);
      if (chats.size) sharedWith.set(id, chats);
    }
    loaded = true;
  })().finally(() => {
    loaded = true;
  });
  return restored;
}

function save(): void {
  const area = storage();
  if (!area) return;
  writes = writes
    .catch(() => undefined)
    .then(() => restoreTabOwnershipState())
    .then(() =>
      area
        .set({
          [STORAGE_KEY]: {
            entries: Object.fromEntries(
              [...ownership].map(([tabId, value]) => [
                tabId,
                { kind: value.kind, ...(value.chatId ? { chatId: value.chatId } : {}) },
              ]),
            ),
            shares: Object.fromEntries(
              [...sharedWith].map(([tabId, chats]) => [tabId, [...chats]]),
            ),
          },
        })
        .catch(() => undefined),
    );
}

/** How many close notes one chat keeps, for its next cell's note. */
const MAX_NOTES_PER_CHAT = 20;
/** The channel for closes with no chat; only a reader without a chat sees them. */
const CHATLESS = "";

export function setTabOwnership(tabId: number, ownershipKind: TabOwnership, chatId?: string): void {
  ownership.set(tabId, { kind: ownershipKind, ...(chatId ? { chatId } : {}) });
  save();
}

/**
 * The tab's ownership as `chatId` sees it: a tab another chat opened is borrowed for this one.
 * Without a chat id the answer is the tab's own kind.
 */
export function tabOwnership(tabId: number, chatId?: string): TabOwnership | undefined {
  const entry = ownership.get(tabId);
  if (!entry) return undefined;
  if (entry.kind === "owned" && chatId !== undefined && entry.chatId !== undefined)
    return entry.chatId === chatId ? "owned" : "borrowed";
  return entry.kind;
}

/** The chat that opened an owned tab, if one did. */
export function tabOwnerChat(tabId: number): string | undefined {
  const entry = ownership.get(tabId);
  return entry?.kind === "owned" ? entry.chatId : undefined;
}

/**
 * True only for a tab the agent opened, and (given a chat) only for the chat that opened it; an
 * unknown tab belongs to the user.
 */
export function isOwnedTab(tabId: number, chatId?: string): boolean {
  return tabOwnership(tabId, chatId) === "owned";
}

export function forgetTabOwnership(tabId: number): void {
  const had = ownership.delete(tabId);
  const hadShares = sharedWith.delete(tabId);
  if (had || hadShares) save();
}

/**
 * Explicit shares: chats that took this tab on purpose (attachTab, an ability replay binding
 * its caller's tab). Sharing never moves ownership — the opener still owns the tab and its
 * tidy-up — it only lets the named chat drive the same tab. Ambient paths never add a share.
 */
export function shareTabWith(tabId: number, chatId: string): void {
  let chats = sharedWith.get(tabId);
  if (!chats) sharedWith.set(tabId, (chats = new Set()));
  if (!chats.has(chatId)) {
    chats.add(chatId);
    save();
  }
}

export function tabSharedWith(tabId: number, chatId: string): boolean {
  return sharedWith.get(tabId)?.has(chatId) ?? false;
}

/** Every chat a tab is explicitly shared with (used to protect shared work from tidy-up). */
export function tabSharedChats(tabId: number): string[] {
  return [...(sharedWith.get(tabId) ?? [])];
}

/** A finished session's explicit shares end with it; other chats' shares stay. */
export function forgetChatShares(chatId: string): void {
  let changed = false;
  for (const [tabId, chats] of sharedWith) {
    if (!chats.delete(chatId)) continue;
    changed = true;
    if (!chats.size) sharedWith.delete(tabId);
  }
  if (changed) save();
}

/** A tab id Chrome replaced (discard/prerender) keeps its ownership and explicit shares. */
export function moveTabOwnership(fromTabId: number, toTabId: number): void {
  if (fromTabId === toTabId) return;
  const entry = ownership.get(fromTabId);
  if (entry) {
    ownership.delete(fromTabId);
    ownership.set(toTabId, entry);
  }
  const chats = sharedWith.get(fromTabId);
  if (chats) {
    sharedWith.delete(fromTabId);
    const existing = sharedWith.get(toTabId);
    sharedWith.set(toTabId, existing ? new Set([...existing, ...chats]) : new Set(chats));
  }
  if (entry || chats) save();
}

/** Transfers an owned tab from one chat to another (stale claim reclaim or idle hand-off). */
export function transferTabOwnership(tabId: number, fromChatId: string, toChatId: string): boolean {
  const entry = ownership.get(tabId);
  if (entry?.kind !== "owned" || entry.chatId !== fromChatId) return false;
  ownership.set(tabId, { kind: "owned", chatId: toChatId });
  save();
  return true;
}

/** How many tabs carry an ownership entry (a closed tab must not keep one). */
export function trackedOwnershipCount(): number {
  return ownership.size;
}

/** Records that a tab closed, with the sentence that explains it. */
export function noteClosedTab(tabId: number, reason: ClosedTabReason, url?: string): void {
  add(CHATLESS, { tabId, reason, at: Date.now(), ...(url ? { url } : {}) });
}

/** Records a close against a chat, so that chat's next result can say what happened. */
export function noteChatClosedTab(
  chatId: string | undefined,
  tabId: number,
  reason: ClosedTabReason,
  url?: string,
): void {
  add(chatId ?? CHATLESS, { tabId, reason, at: Date.now(), ...(url ? { url } : {}) });
}

function add(key: string, note: ClosedTabNote): void {
  const notes = closed.get(key) ?? [];
  notes.push(note);
  while (notes.length > MAX_NOTES_PER_CHAT) notes.shift();
  closed.set(key, notes);
}

/**
 * The tabs this chat closed since `since`, for a cell's `closed_tabs` note. Each chat reads only
 * its own channel (a chatless reader, the chatless one), so one chat never sees another's tabs.
 * Reading drains what it returns; notes older than `since` stay for a later reader.
 */
export function takeClosedTabs(chatId: string | undefined, since = 0): ClosedTabNote[] {
  const key = chatId ?? CHATLESS;
  const all = closed.get(key) ?? [];
  const notes = all.filter((note) => note.at >= since).sort((a, b) => a.at - b.at);
  const kept = all.filter((note) => note.at < since);
  if (kept.length) closed.set(key, kept);
  else closed.delete(key);
  return notes.filter(
    (note, index) => notes.findIndex((other) => other.tabId === note.tabId) === index,
  );
}

/** The `closed_tabs` line appended to a browser_code result, or "" when nothing closed. */
export function closedTabsNote(chatId: string | undefined, since = 0): string {
  const notes = takeClosedTabs(chatId, since);
  if (!notes.length) return "";
  const one = (note: ClosedTabNote) =>
    `tab ${note.tabId}${note.url ? ` (${note.url})` : ""}: ${note.reason}`;
  return `\nclosed_tabs: ${notes.map(one).join("; ")}. If you still need a tab, open it again and call page.keep() (keepTab()) so the tidy-up leaves it open.`;
}

/** Test seam: forget every ownership and note. */
export function resetTabOwnership(): void {
  ownership.clear();
  closed.clear();
  sharedWith.clear();
  loaded = true;
}
