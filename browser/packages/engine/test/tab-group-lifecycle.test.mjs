import assert from "node:assert/strict";
import test from "node:test";

const tabs = new Map();
const groups = new Map();
const removed = [];
const event = { addListener() {} };
let nextGroup = 100;
const storage = { get: async () => ({}), set: async () => undefined };
globalThis.chrome = {
  storage: { local: storage, session: storage },
  tabs: {
    get: async (id) => tabs.get(id),
    query: async ({ groupId }) => [...tabs.values()].filter((tab) => tab.groupId === groupId),
    group: async ({ tabIds, groupId, createProperties }) => {
      const id = groupId ?? nextGroup++;
      if (!groups.has(id)) groups.set(id, { id, windowId: createProperties.windowId });
      tabs.get(tabIds).groupId = id;
      return id;
    },
    ungroup: async (id) => {
      tabs.get(id).groupId = -1;
    },
    remove: async (id) => {
      removed.push(id);
      tabs.delete(id);
    },
  },
  tabGroups: {
    TAB_GROUP_ID_NONE: -1,
    get: async (id) => groups.get(id),
    query: async () => [...groups.values()],
    update: async (id, props) => Object.assign(groups.get(id), props),
  },
  windows: { getLastFocused: async () => ({ id: 1, focused: true }) },
  debugger: { detach: async () => undefined },
  runtime: { onStartup: event },
};
const { engineConfig } = await import("../dist/engine-config.js");
engineConfig.tabGroups = true;
engineConfig.tabGroupTitle = () => "Graft";
const { groupAgentTab, noteAgentStep, isAgentGroupId } =
  await import("../dist/native-browser-groups.js");
const {
  borrowAgentTab,
  guardAgentTab,
  tidyChatTabs,
  trackAgentTab,
  closeChatTab,
  keepAgentTabForUser,
  keepStepsTabs,
} = await import("../dist/native-browser-tab-cleanup.js");
const { browserRun, handleBrowserRelease } = await import("../dist/native-browser-session.js");
const { isOwnedTab } = await import("../dist/native-browser-tab-ownership.js");
const { setTabRecording } = await import("../dist/native-browser-cursor.js");

function tab(id, options = {}) {
  const result = { id, windowId: 1, groupId: -1, url: "https://example.test/", ...options };
  tabs.set(id, result);
  return result;
}
async function adopt(id, chat) {
  const value = tab(id);
  borrowAgentTab(id);
  for (let i = 0; i < 5; i++) await noteAgentStep(id, chat);
  assert.equal(isAgentGroupId(value.groupId), true);
  return value;
}
async function opened(id, chat, options) {
  const value = tab(id, options);
  trackAgentTab(id, chat);
  await groupAgentTab(id, 1, chat);
  assert.equal(isAgentGroupId(value.groupId), true);
  return value;
}
async function waitReleased(value) {
  for (let i = 0; i < 100 && value.groupId !== -1; i++)
    await new Promise((done) => setTimeout(done, 2));
  assert.equal(value.groupId, -1);
}

test("end of run returns an adopted user tab without closing it", async () => {
  const borrowed = await adopt(1, "borrow");
  assert.deepEqual(await tidyChatTabs("borrow"), []);
  assert.equal(borrowed.groupId, -1);
  assert.equal(tabs.has(1), true);
  assert.equal(removed.includes(1), false);
});

test("a finished cell or explicit release returns borrowed tabs even without a tidy", async () => {
  browserRun("cell", true);
  browserRun("cell", true);
  const borrowed = await adopt(2, "cell");
  browserRun("cell", false);
  assert.equal(isAgentGroupId(borrowed.groupId), true, "a parallel cell is still running");
  browserRun("cell", false);
  await waitReleased(borrowed);
  const explicit = await adopt(3, "explicit");
  assert.equal(handleBrowserRelease({ kind: "browser.release", chatId: "explicit" }), true);
  await waitReleased(explicit);
  assert.equal(tabs.has(2) && tabs.has(3), true);
});

test("the last temporary tab closes even if it is active in the focused window", async () => {
  await opened(4, "temporary", { active: true });
  assert.deepEqual(await tidyChatTabs("temporary"), [4]);
  assert.equal(tabs.has(4), false);
});

test("page.keep's ownership transfer ungroups the owned tab and relinquishes close authority", async () => {
  const kept = await opened(5, "keep");
  await keepAgentTabForUser(5);
  assert.equal(kept.groupId, -1);
  assert.equal(isOwnedTab(5, "keep"), false);
  keepStepsTabs("keep", [
    { action: { op: "openTab" }, result: { kind: "tab", tab: { target: { tabId: 5 } } } },
  ]);

  assert.deepEqual(await tidyChatTabs("keep"), []);
  assert.equal((await closeChatTab("keep", 5)).detached, true);
  assert.equal(tabs.has(5), true);
});

test("an owned tab protected by an active handoff or recording stays open", async () => {
  await opened(6, "guard");
  await opened(7, "guard");
  guardAgentTab(6, true);
  setTabRecording(7, { cursor: true });
  assert.deepEqual(await tidyChatTabs("guard"), []);
  assert.equal(tabs.has(6) && tabs.has(7), true);
  guardAgentTab(6, false);
  setTabRecording(7, undefined);
  assert.equal((await tidyChatTabs("guard")).length, 2);
});

test("an armed remote handoff is kept and ungrouped through daemon tidy", async () => {
  const held = await opened(10, "remote");
  const sibling = await opened(11, "remote");
  assert.equal(
    handleBrowserRelease({
      kind: "browser.release",
      chatId: "remote",
      tidy: true,
      protectedTabIds: [held.id],
    }),
    true,
  );
  await waitReleased(held);
  for (let i = 0; i < 100 && tabs.has(sibling.id); i++)
    await new Promise((done) => setTimeout(done, 2));
  assert.equal(tabs.has(held.id), true);
  assert.equal(isOwnedTab(held.id), false);
  assert.equal(tabs.has(sibling.id), false);
});

test("existing user groups and a tab moved into a user group are left alone", async () => {
  const original = tab(8, { groupId: 777 });
  for (let i = 0; i < 6; i++) await noteAgentStep(8, "personal");
  const moved = await opened(9, "personal");
  moved.groupId = 777;
  assert.deepEqual(await tidyChatTabs("personal"), []);
  assert.equal(original.groupId, 777);
  assert.equal(moved.groupId, 777);
  assert.equal(tabs.has(8) && tabs.has(9), true);
});
