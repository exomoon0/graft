// A new tab in the user's tabs always goes into an existing normal window: macOS Chrome must
// not spawn a stray separate window, and nothing may focus a window behind the user's back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const windows = [
  { id: 1, focused: false, type: "normal" },
  { id: 2, focused: true, type: "normal" },
  { id: 3, focused: true, type: "popup" },
];
const tabCreates = [];
const windowCreates = [];
const windowUpdates = [];
const liveTabs = new Map([[50, { id: 50, windowId: 4, url: "https://example.test/" }]]);

function sink() {
  return { addListener() {}, removeListener() {}, hasListener: () => false };
}

globalThis.chrome = {
  windows: {
    getAll: async () => windows,
    get: async (id) => {
      if (id === 4) return { id: 4, focused: false, type: "normal" };
      return windows.find((window) => window.id === id);
    },
    create: async (options) => {
      windowCreates.push(options);
      return { id: 9, focused: Boolean(options?.focused), type: "normal", tabs: [] };
    },
    update: async (id, change) => {
      windowUpdates.push([id, change]);
      return { id, ...change };
    },
    onCreated: sink(),
    onRemoved: sink(),
    onFocusChanged: sink(),
  },
  tabs: {
    get: async (id) => {
      const tab = liveTabs.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      return tab;
    },
    create: async (options) => {
      tabCreates.push(options);
      return { id: 31, windowId: options?.windowId ?? 99, url: options?.url ?? "about:blank" };
    },
    query: async () => [],
    update: async (id, change) => ({ id, windowId: 1, ...change }),
    onCreated: sink(),
    onUpdated: sink(),
    onMoved: sink(),
    onAttached: sink(),
    onActivated: sink(),
    onRemoved: sink(),
    onReplaced: sink(),
  },
  storage: {
    local: { get: async () => ({}), set: async () => undefined },
    session: { get: async () => ({}), set: async () => undefined },
  },
  runtime: {
    id: "test",
    getURL: (path) => `chrome-extension://graft/${path}`,
    sendMessage: async () => undefined,
    onMessage: sink(),
  },
  alarms: { create() {}, onAlarm: sink() },
};

const { createTab } = await import("../dist/native-browser-open-tab.js");

const step = {
  op: "openTab",
  clientInstanceId: "00000000-0000-4000-8000-000000000001",
  url: "https://example.test/",
  background: true,
};

test.beforeEach(() => {
  tabCreates.length = 0;
  windowCreates.length = 0;
  windowUpdates.length = 0;
});

test("a tab in the user's space reuses the focused existing normal window", async () => {
  const { tab } = await createTab(step, "chat-a", "tabs");
  assert.equal(tabCreates.length, 1);
  assert.equal(tabCreates[0].windowId, 2, "the focused normal window is passed to tabs.create");
  assert.equal(tabCreates[0].active, false, "a background tab never activates");
  assert.deepEqual(windowCreates, [], "no stray window is created");
  assert.deepEqual(
    windowUpdates.filter(([, change]) => change?.focused === true),
    [],
    "no window is focused",
  );
  assert.equal(tab.windowId, 2);
});

test("a tab beside the chat's own tab reuses that tab's window", async () => {
  const own = { ...step, windowOf: 50 };
  const { tab, followed } = await createTab(own, "chat-a", "tabs");
  assert.equal(tabCreates[0].windowId, 4);
  assert.equal(followed, true);
  assert.deepEqual(windowCreates, []);
  assert.equal(tab.windowId, 4);
});

test("sweep and job workers no longer force a separate window", () => {
  for (const file of ["code-sweep-code.js", "code-job-code.js"]) {
    const source = readFileSync(new URL(`../dist/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /space:\s*['"]window['"]/,
      `${file} must not force space: 'window'`,
    );
  }
});
