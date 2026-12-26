// P5 tab/session ownership hardening: shared-tab claims stay with their opener, stale claims
// transfer cleanly, replaced tabs/locks follow their live id, idle cleanup spares active runs,
// used popups are never called unused, and ownership is cleared whenever tracking is dropped.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const tabs = new Map();
const localStore = {};
const sessionStore = {};
const dnrCalls = [];
const detached = [];
const removed = [];
const tabGroups = new Map();

function storageArea(store) {
  return {
    get: async (key) => {
      if (typeof key === "string") return { [key]: store[key] };
      if (Array.isArray(key)) return Object.fromEntries(key.map((name) => [name, store[name]]));
      return { ...store };
    },
    set: async (items) => Object.assign(store, items),
    remove: async (key) => {
      if (Array.isArray(key)) for (const name of key) delete store[name];
      else delete store[key];
    },
  };
}
const sink = { addListener() {} };
globalThis.chrome = {
  storage: {
    local: storageArea(localStore),
    session: storageArea(sessionStore),
    onChanged: sink,
  },
  debugger: { detach: async ({ tabId }) => detached.push(tabId), onDetach: sink },
  action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
  tabs: {
    get: async (id) => tabs.get(id),
    query: async (filter = {}) =>
      [...tabs.values()].filter(
        (tab) => filter.groupId === undefined || tab.groupId === filter.groupId,
      ),
    remove: async (id) => {
      removed.push(id);
      tabs.delete(id);
    },
    ungroup: async (id) => {
      const tab = tabs.get(id);
      if (tab) tab.groupId = -1;
    },
    group: async ({ tabIds, groupId }) => {
      const id = groupId ?? 100;
      if (!tabGroups.has(id))
        tabGroups.set(id, { id, title: "", windowId: tabs.get(tabIds)?.windowId });
      const tab = tabs.get(tabIds);
      if (tab) tab.groupId = id;
      return id;
    },
    update: async () => undefined,
    sendMessage: async () => undefined,
    onRemoved: sink,
    onUpdated: sink,
    onActivated: sink,
    onReplaced: sink,
  },
  tabGroups: {
    TAB_GROUP_ID_NONE: -1,
    get: async (id) => tabGroups.get(id),
    query: async () => [...tabGroups.values()],
    update: async (id, props) => Object.assign(tabGroups.get(id) ?? {}, props),
    onRemoved: sink,
  },
  windows: { getLastFocused: async () => undefined },
  runtime: {
    id: "test",
    getURL: (p) => `chrome-extension://test/${p}`,
    onStartup: sink,
    sendMessage: async () => undefined,
  },
  alarms: { create() {}, onAlarm: sink },
  declarativeNetRequest: {
    updateSessionRules: async (value) => {
      dnrCalls.push(value);
    },
  },
};

const cleanup = await import("../dist/native-browser-tab-cleanup.js");
const ownership = await import("../dist/native-browser-tab-ownership.js");
const session = await import("../dist/native-browser-session.js");
const locks = await import("../dist/native-browser-tab-locks.js");

function tab(id, extra = {}) {
  const value = {
    id,
    windowId: 1,
    groupId: -1,
    active: false,
    url: "https://example.test/",
    ...extra,
  };
  tabs.set(id, value);
  return value;
}
function trackAged(tabId, ageMs, chatId, options) {
  const realNow = Date.now;
  Date.now = () => realNow() - ageMs;
  try {
    cleanup.trackAgentTab(tabId, chatId, options);
  } finally {
    Date.now = realNow;
  }
}

test("a shared tab keeps its opener, lets the borrower drive, and refuses a third chat", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(10);
  cleanup.trackAgentTab(10, "chat-a");
  session.bindBrowserSession(10, "chat-a");
  session.browserRun("chat-a", true);
  try {
    ownership.shareTabWith(10, "chat-b");
    // A borrower binding never steals the session claim.
    session.bindBrowserSession(10, "chat-b");
    assert.equal(session.browserSessionOwner(10), "chat-a");
    const { assertNotForeignTab } = await import("../dist/native-browser-tabs.js");
    await assertNotForeignTab(10, "chat-b");
    await assert.rejects(() => assertNotForeignTab(10, "chat-c"), /CLAIM_CONFLICT/);
    // The owner's tidy leaves a tab another chat still explicitly shares.
    assert.deepEqual(await cleanup.tidyChatTabs("chat-a"), []);
    assert.equal(tabs.has(10), true);
    await session.releaseBrowserSessions("chat-b");
    assert.equal(session.browserSessionOwner(10), "chat-a", "borrower release keeps opener");
    assert.deepEqual(await cleanup.tidyChatTabs("chat-a"), [10]);
    assert.equal(tabs.has(10), false);
  } finally {
    session.browserRun("chat-a", false);
  }
});

test("a stale foreign claim is handed to the reclaiming chat, not merely dropped", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(43);
  trackAged(43, cleanup.OWNER_STALE_MS + 60_000, "owner");
  session.bindBrowserSession(43, "owner");
  assert.equal(cleanup.reclaimForeignTab(43, "owner", "other"), true);
  assert.equal(ownership.tabOwnerChat(43), "other");
  assert.equal(ownership.isOwnedTab(43, "other"), true);
  assert.equal(session.browserSessionOwner(43), "other");
  assert.deepEqual(cleanup.mineTabIds("other"), [43]);
  // The new owner can close and tidy the reclaimed tab as its own.
  assert.deepEqual(await cleanup.tidyChatTabs("other"), [43]);
  assert.equal(ownership.trackedOwnershipCount(), 0);
});

test("an idle owner's tab is handed cleanly to the next chat that writes", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(45);
  cleanup.trackAgentTab(45, "chat-idle");
  session.bindBrowserSession(45, "chat-idle");
  const { assertNotForeignTab } = await import("../dist/native-browser-tabs.js");
  await assertNotForeignTab(45, "chat-next");
  assert.equal(ownership.tabOwnerChat(45), "chat-next");
  assert.equal(session.browserSessionOwner(45), "chat-next");
  assert.deepEqual(cleanup.mineTabIds("chat-next"), [45]);
});

test("forgetting a tab clears its ownership claim", () => {
  ownership.resetTabOwnership();
  cleanup.trackAgentTab(70, "chat-x");
  assert.equal(ownership.tabOwnerChat(70), "chat-x");
  cleanup.forgetAgentTab(70);
  assert.equal(ownership.tabOwnerChat(70), undefined);
  assert.equal(ownership.isOwnedTab(70, "chat-x"), false);
});

test("a replaced tab carries tracking, ownership, shares and guards to its new id", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(50);
  cleanup.trackAgentTab(50, "chat-r");
  ownership.shareTabWith(50, "chat-s");
  cleanup.guardAgentTab(50, true);
  tabs.delete(50);
  tab(51);
  cleanup.replaceAgentTab(50, 51);
  assert.deepEqual(cleanup.mineTabIds("chat-r"), [51]);
  assert.equal(ownership.tabOwnerChat(51), "chat-r");
  assert.equal(ownership.tabSharedWith(51, "chat-s"), true);
  cleanup.guardAgentTab(51, false);
  ownership.forgetChatShares("chat-s");
  assert.deepEqual(await cleanup.tidyChatTabs("chat-r"), [51]);
  assert.equal(tabs.has(51), false);
});

test("idle cleanup never closes a tab whose chat still has a cell in flight", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(60, { groupId: -1 });
  trackAged(60, 30 * 60_000, "chat-busy");
  session.browserRun("chat-busy", true);
  try {
    assert.deepEqual(await cleanup.cleanupAgentTabs({ minutes: 1 }), []);
    assert.equal(tabs.has(60), true);
  } finally {
    session.browserRun("chat-busy", false);
  }
  assert.deepEqual(await cleanup.cleanupAgentTabs({ minutes: 1 }), [60]);
});

test("a popup the agent drove is used and not reaped as unused", async () => {
  ownership.resetTabOwnership();
  tabs.clear();
  tab(61, { groupId: -1 });
  tab(62, { groupId: -1 });
  cleanup.trackAgentTab(61, "chat-p", { popup: true, url: "https://popup.test/used" });
  cleanup.trackAgentTab(62, "chat-p", { popup: true, url: "https://popup.test/unused" });
  cleanup.touchAgentTab(61);
  assert.deepEqual(cleanup.unusedAgentTabs("chat-p"), [
    { tabId: 62, url: "https://popup.test/unused" },
  ]);
  assert.deepEqual(await cleanup.reapChatPopups("chat-p"), [62]);
  assert.equal(tabs.has(61), true);
  assert.equal(tabs.has(62), false);
});

test("tab locks replace old rules and follow a replaced tab id", async () => {
  dnrCalls.length = 0;
  await locks.setTabLocks(80, { readOnly: true, allowedOrigins: ["https://a.test"] });
  assert.equal(dnrCalls.length, 1);
  const firstRules = dnrCalls[0].addRules ?? [];
  assert.equal(firstRules.length, 2);
  await locks.setTabLocks(80, { readOnly: true });
  assert.deepEqual(
    dnrCalls[1].removeRuleIds,
    firstRules.map((rule) => rule.id),
  );
  assert.equal(dnrCalls[1].addRules, undefined);
  assert.deepEqual(await locks.tabLocks(80), { readOnly: true, ruleIds: [] });

  await locks.setTabLocks(80, { readOnly: true, allowedOrigins: ["https://b.test"] });
  const lockedRules = dnrCalls[2].addRules ?? [];
  assert.equal(lockedRules.length, 2);
  await locks.replaceTabLocks(80, 81);
  assert.equal(await locks.tabLocks(80), undefined);
  const migrated = await locks.tabLocks(81);
  assert.equal(migrated?.readOnly, true);
  assert.deepEqual(migrated?.allowedOrigins, ["https://b.test"]);
  assert.deepEqual(
    dnrCalls.at(-1).removeRuleIds,
    lockedRules.map((rule) => rule.id),
  );
  assert.ok(
    (dnrCalls.at(-1).addRules ?? []).every((rule) => rule.condition.tabIds[0] === 81),
    "migrated DNR rules target the new tab id",
  );
});

test("only openTab results are counted as opened tabs", async () => {
  const host = await readFile(new URL("../src/code-runtime-host.ts", import.meta.url), "utf8");
  assert.match(host, /if \(step\.op === "openTab"\) cell\.opened\.set\(/);
});

test("ownership and explicit shares survive a service worker restart", async () => {
  ownership.resetTabOwnership();
  cleanup.trackAgentTab(90, "chat-r");
  ownership.shareTabWith(90, "chat-share");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const restarted = await import("../dist/native-browser-tab-ownership.js?restart=1");
  await restarted.restoreTabOwnershipState();
  assert.equal(restarted.tabOwnerChat(90), "chat-r");
  assert.equal(restarted.isOwnedTab(90, "chat-share"), false);
  assert.equal(restarted.tabSharedWith(90, "chat-share"), true);
  ownership.resetTabOwnership();
  cleanup.forgetAgentTab(90);
});
