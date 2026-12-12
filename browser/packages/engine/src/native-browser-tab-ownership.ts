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

/** How many close notes one chat keeps, for its next cell's note. */
const MAX_NOTES_PER_CHAT = 20;
/** The channel for closes with no chat; only a reader without a chat sees them. */
const CHATLESS = "";

export function setTabOwnership(tabId: number, ownershipKind: TabOwnership, chatId?: string): void {
  ownership.set(tabId, { kind: ownershipKind, ...(chatId ? { chatId } : {}) });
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
  ownership.delete(tabId);
  sharedWith.delete(tabId);
}

/**
 * Explicit shares: chats that took this tab on purpose (attachTab, an ability replay binding
 * its caller's tab). Sharing never moves ownership — the opener still owns the tab and its
 * tidy-up — it only lets the named chat drive the same tab. Ambient paths never add a share.
 */
const sharedWith = new Map<number, Set<string>>();

export function shareTabWith(tabId: number, chatId: string): void {
  let chats = sharedWith.get(tabId);
  if (!chats) sharedWith.set(tabId, (chats = new Set()));
  chats.add(chatId);
}

export function tabSharedWith(tabId: number, chatId: string): boolean {
  return sharedWith.get(tabId)?.has(chatId) ?? false;
}

/** A finished session's explicit shares end with it; other chats' shares stay. */
export function forgetChatShares(chatId: string): void {
  for (const [tabId, chats] of sharedWith) {
    chats.delete(chatId);
    if (!chats.size) sharedWith.delete(tabId);
  }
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
}
