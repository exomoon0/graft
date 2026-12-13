// A background space window must never take the screen: creating one issues zero
// windows.update({focused:true}) calls. That call activates the whole browser app on
// macOS, stealing focus from whatever app is in front - even when the window being
// refocused is the user's own. Only an explicit foreground switch may focus a window.
import assert from "node:assert/strict";
import test from "node:test";

const windowUpdates = [];
const windowCreates = [];

function sink() {
  return { addListener() {}, removeListener() {}, hasListener: () => false };
}

const userWindow = {
  id: 1,
  focused: true,
  state: "normal",
  type: "normal",
  width: 1400,
  height: 1000,
  incognito: false,
};
const userTab = {
  id: 11,
  windowId: 1,
  index: 0,
  url: "https://example.test/",
  title: "Example",
  status: "complete",
  active: true,
  pinned: false,
  discarded: false,
  incognito: false,
  groupId: -1,
};

globalThis.chrome = {
  windows: {
    getAll: async () => [userWindow],
    get: async (id) => (id === 1 ? userWindow : { ...userWindow, id, focused: false }),
    create: async (options) => {
      windowCreates.push(options);
      return {
        id: 2,
        focused: Boolean(options?.focused),
        state: "normal",
        type: "normal",
        tabs: [{ ...userTab, id: 21, windowId: 2, active: true, url: "about:blank" }],
      };
    },
    update: async (id, change) => {
      windowUpdates.push([id, change]);
      return { ...userWindow, id, ...change };
    },
    onCreated: sink(),
    onRemoved: sink(),
    onFocusChanged: sink(),
  },
  tabs: {
    query: async () => [userTab],
    get: async (id) => (id === 21 ? { ...userTab, id, windowId: 2 } : userTab),
    create: async (options) => ({ ...userTab, id: 31, ...options }),
    update: async (id, change) => ({ ...userTab, id, ...change }),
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
  scripting: { executeScript: async () => [] },
};

class FakeSocket {
  constructor() {
    this.listeners = new Map();
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((item) => item !== fn),
    );
  }
  send(data) {
    const message = JSON.parse(String(data));
    const reply = {
      kind: "browser.inventory.applied",
      generation: message.generation,
      lastSequence: message.sequence ?? 0,
    };
    queueMicrotask(() => {
      for (const fn of this.listeners.get("message") ?? []) fn({ data: JSON.stringify(reply) });
    });
  }
  close() {}
}

const IDENTITY = {
  clientInstanceId: "091b9308-1ee9-420e-b71f-a564a5a27701",
  browserRunId: "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8",
};

const { synchronizeBrowserInventory, currentFocusedWindowId } =
  await import("../dist/native-inventory-client.js");
const { spaceWindow } = await import("../dist/native-browser-spaces.js");
const { bringTabToFront } = await import("../dist/code-tab-front.js");

test.beforeEach(() => {
  windowUpdates.length = 0;
  windowCreates.length = 0;
});

test("creating a background space window never focuses any window", async () => {
  await synchronizeBrowserInventory(new FakeSocket(), IDENTITY);
  // The bug only fires when the inventory knows the user's focused window, so pin
  // that precondition down first: without it the test would pass vacuously.
  assert.equal(currentFocusedWindowId(), 1);

  windowCreates.length = 0;
  windowUpdates.length = 0;
  const created = await spaceWindow("chat-background-space");

  assert.equal(created.windowId, 2);
  assert.equal(windowCreates.length, 1);
  assert.equal(windowCreates[0].focused, false, "the space window itself opens unfocused");
  assert.deepEqual(
    windowUpdates.filter(([, change]) => change?.focused === true),
    [],
    "background space creation must not refocus the user's window (that activates the browser app)",
  );
});

test("an explicit foreground switch still focuses its window", async () => {
  const calls = [];
  const api = {
    tabs: {
      get: async (id) => ({ id, windowId: 3, groupId: -1 }),
      update: async (id, change) => calls.push(["tab", id, change]),
    },
    tabGroups: { get: async () => undefined, update: async () => undefined },
    windows: { update: async (id, change) => calls.push(["window", id, change]) },
  };
  const result = await bringTabToFront({ target: { tabId: 42 } }, api, {
    backgroundMode: true,
    agentInFront: false,
    explicitForeground: true,
  });
  assert.equal(result.active, true);
  assert.deepEqual(calls, [
    ["tab", 42, { active: true }],
    ["window", 3, { focused: true }],
  ]);
});

test("a held-in-background switch still does not focus its window", async () => {
  const calls = [];
  const api = {
    tabs: {
      get: async (id) => ({ id, windowId: 3, groupId: -1 }),
      update: async (id, change) => calls.push(["tab", id, change]),
    },
    tabGroups: { get: async () => undefined, update: async () => undefined },
    windows: { update: async (id, change) => calls.push(["window", id, change]) },
  };
  const result = await bringTabToFront({ target: { tabId: 42 } }, api, {
    backgroundMode: true,
    agentInFront: false,
  });
  assert.equal(result.heldInBackground, true);
  assert.deepEqual(calls, []);
});
