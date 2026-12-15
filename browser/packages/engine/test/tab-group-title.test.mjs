// The shared agent tab group shows a clean state title ("Graft", "Graft · 2 active",
// "Graft · needs you"): no owner marker and never the raw "shared--" key. The state comes
// from live runs (browserRun), not from which chats merely have tabs in the group.
import assert from "node:assert/strict";
import test from "node:test";

const groups = new Map();
let nextGroup = 100;
globalThis.chrome = {
  storage: {
    local: { get: async () => ({}), set: async () => undefined },
    session: { get: async () => ({}), set: async () => undefined },
    onChanged: { addListener() {} },
  },
  tabs: {
    get: async (id) => ({ id, windowId: 1, groupId: -1 }),
    query: async () => [],
    group: async ({ groupId }) => {
      const id = groupId ?? nextGroup++;
      if (!groups.has(id)) groups.set(id, { id, windowId: 1, title: "" });
      return id;
    },
    ungroup: async () => undefined,
    onRemoved: { addListener() {} },
  },
  tabGroups: {
    get: async (id) => groups.get(id) ?? Promise.reject(new Error("no group")),
    query: async () => [...groups.values()],
    update: async (id, props) => Object.assign(groups.get(id), props),
    onRemoved: { addListener() {} },
  },
};

const { engineConfig } = await import("../dist/engine-config.js");
engineConfig.tabGroupTitle = (_owner, title) => title ?? "Graft";
const { groupAgentTab, refreshSharedGroupTitles } =
  await import("../dist/native-browser-groups.js");
const { browserRun, noteWaitingForUser } = await import("../dist/native-browser-session.js");

test("the shared group title carries no marker and no shared-- key", async () => {
  await groupAgentTab(1, 1, "chat-aaaaaaaa", "Chat A");
  await groupAgentTab(2, 1, "chat-bbbbbbbb", "Chat B");
  const titles = [...groups.values()].map((group) => group.title);
  assert.equal(groups.size, 1, "both chats share one group");
  for (const title of titles) {
    assert.doesNotMatch(title, /shared--/);
    assert.doesNotMatch(title, /⁣/);
  }
  assert.equal(titles[0], "Graft", "no cell in flight: idle, however many chats have tabs");
});

test("the title follows runs and waiting state, repainted on change", async () => {
  const title = () => [...groups.values()][0]?.title;
  browserRun("chat-aaaaaaaa", true);
  await refreshSharedGroupTitles();
  assert.equal(title(), "Graft · working");
  browserRun("chat-bbbbbbbb", true);
  await refreshSharedGroupTitles();
  assert.equal(title(), "Graft · 2 active");
  noteWaitingForUser("chat-aaaaaaaa", true);
  await refreshSharedGroupTitles();
  assert.equal(title(), "Graft · needs you");
  noteWaitingForUser("chat-aaaaaaaa", false);
  browserRun("chat-aaaaaaaa", false);
  browserRun("chat-bbbbbbbb", false);
  await refreshSharedGroupTitles();
  assert.equal(title(), "Graft");
});
