// A tab the agent opened is owned: closing it closes it. A tab the user already had is borrowed:
// closing it only lets go. Every close is explained once, so the model can say why a tab went away.
import assert from "node:assert/strict";
import test from "node:test";

const tabs = new Map();
const removed = [];
const detached = [];
globalThis.chrome = {
  storage: {
    local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
  },
  debugger: { detach: async ({ tabId }) => detached.push(tabId) },
  tabs: {
    get: async (id) => tabs.get(id),
    remove: async (id) => {
      removed.push(id);
      tabs.delete(id);
    },
    ungroup: async () => undefined,
  },
  runtime: { onStartup: { addListener() {} } },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  windows: { getLastFocused: async () => undefined },
  tabGroups: { TAB_GROUP_ID_NONE: -1 },
};

const { trackAgentTab, borrowAgentTab, closeChatTab } =
  await import("../dist/native-browser-tab-cleanup.js");
const {
  closedTabsNote,
  forgetChatShares,
  forgetTabOwnership,
  isOwnedTab,
  noteChatClosedTab,
  noteClosedTab,
  resetTabOwnership,
  shareTabWith,
  tabSharedWith,
  tabOwnerChat,
  trackedOwnershipCount,
  tabOwnership,
  takeClosedTabs,
} = await import("../dist/native-browser-tab-ownership.js");

test("an opened tab is owned and a borrowed one is not", async () => {
  resetTabOwnership();
  tabs.set(1, { id: 1, groupId: -1, url: "https://example.test/" });
  tabs.set(2, { id: 2, groupId: -1, url: "https://user.test/" });
  trackAgentTab(1, "chat-a");
  borrowAgentTab(2);
  assert.equal(tabOwnership(1), "owned");
  assert.equal(tabOwnership(2), "borrowed");
  assert.equal(isOwnedTab(1), true);
  assert.equal(isOwnedTab(2), false);
  assert.equal(isOwnedTab(3), false, "an unknown tab belongs to the user");
  void closeChatTab;
});

test("closing a borrowed tab detaches and leaves the user's tab open", async () => {
  resetTabOwnership();
  removed.length = 0;
  detached.length = 0;
  tabs.clear();
  tabs.set(2, { id: 2, groupId: -1, url: "https://user.test/" });
  borrowAgentTab(2);
  const result = await closeChatTab("chat-a", 2);
  assert.equal(result.closed, 0);
  assert.equal(result.detached, true);
  assert.match(result.note, /user's \(borrowed\)/);
  assert.equal(tabs.has(2), true);
  assert.deepEqual(removed, []);
  assert.deepEqual(detached, [2]);
});

test("closing an owned tab closes it and explains why", async () => {
  resetTabOwnership();
  removed.length = 0;
  tabs.clear();
  tabs.set(4, { id: 4, groupId: -1, url: "https://shop.test/cart" });
  trackAgentTab(4, "chat-b");
  const result = await closeChatTab("chat-b", 4);
  assert.deepEqual(result, { closed: 4 });
  assert.equal(tabs.has(4), false);
  const notes = takeClosedTabs("chat-b");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].reason, "closed by browser.closeTab");
  assert.equal(notes[0].url, "https://shop.test/cart");
});

test("the closed_tabs note names each tab and points at keepTab()", () => {
  resetTabOwnership();
  noteChatClosedTab("chat-c", 7, "closed after sitting idle", "https://example.test/a");
  const note = closedTabsNote("chat-c", 0);
  assert.match(
    note,
    /closed_tabs: tab 7 \(https:\/\/example\.test\/a\): closed after sitting idle/,
  );
  assert.match(note, /page\.keep\(\) \(keepTab\(\)\)/);
  assert.equal(closedTabsNote("chat-c", 0), "", "a close is explained exactly once");
});

test("notes before a cell started are not repeated in it", () => {
  resetTabOwnership();
  noteClosedTab(8, "closed at the end of the run");
  assert.deepEqual(takeClosedTabs("chat-d", Date.now() + 1000), []);
});

test("a tab chat A opened is borrowed for chat B, and B's closeTab leaves it open", async () => {
  resetTabOwnership();
  removed.length = 0;
  detached.length = 0;
  tabs.clear();
  tabs.set(10, { id: 10, groupId: -1, url: "https://a.test/" });
  trackAgentTab(10, "chat-a");
  assert.equal(tabOwnership(10, "chat-a"), "owned");
  assert.equal(tabOwnership(10, "chat-b"), "borrowed");
  assert.equal(isOwnedTab(10, "chat-b"), false);
  const result = await closeChatTab("chat-b", 10);
  assert.equal(result.closed, 0);
  assert.equal(result.detached, true);
  assert.equal(tabs.has(10), true);
  assert.deepEqual(removed, []);
  assert.deepEqual(detached, [], "chat A's debugger hold is untouched");
  assert.equal(isOwnedTab(10, "chat-a"), true, "chat A still owns it");
});

test("a chatless close is not handed to some chat's reader", () => {
  resetTabOwnership();
  noteClosedTab(11, "closed by browser.reset", "https://secret-b.test/");
  assert.deepEqual(takeClosedTabs("chat-a"), [], "chat A never sees an unattached close");
  assert.equal(takeClosedTabs(undefined).length, 1, "the chatless reader still gets it");
});

test("notes older than since stay for a later reader", () => {
  resetTabOwnership();
  noteChatClosedTab("chat-e", 12, "closed at the end of the run");
  assert.deepEqual(takeClosedTabs("chat-e", Date.now() + 1000), []);
  assert.equal(takeClosedTabs("chat-e", 0).length, 1, "the filtered note was kept");
});

test("explicit shares name their chats and end with the session or the tab", () => {
  resetTabOwnership();
  trackAgentTab(21, "chat-owner");
  assert.equal(tabSharedWith(21, "chat-replay"), false, "no share until one is recorded");
  shareTabWith(21, "chat-replay");
  shareTabWith(21, "chat-other");
  assert.equal(tabSharedWith(21, "chat-replay"), true);
  assert.equal(tabSharedWith(21, "chat-owner"), false, "the owner needs no share record");
  assert.equal(tabOwnerChat(21), "chat-owner", "sharing never moves ownership");
  forgetChatShares("chat-replay");
  assert.equal(tabSharedWith(21, "chat-replay"), false, "a finished session's share ends");
  assert.equal(tabSharedWith(21, "chat-other"), true, "other shares stay");
  forgetTabOwnership(21);
  assert.equal(tabSharedWith(21, "chat-other"), false, "a closed tab keeps no shares");
});

test("ownership is dropped when a tab closes", async () => {
  resetTabOwnership();
  tabs.clear();
  tabs.set(13, { id: 13, groupId: -1, url: "https://c.test/" });
  trackAgentTab(13, "chat-f");
  assert.equal(trackedOwnershipCount(), 1);
  await closeChatTab("chat-f", 13);
  assert.equal(trackedOwnershipCount(), 0);
});
