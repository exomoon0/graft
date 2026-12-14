// The approvals inbox's Hand Back reaches the engine as one frame: a pending hand-off's tab
// comes forward through the explicit foreground path, the wait stays open, and anything that
// is not a pending hand-off changes nothing.
import assert from "node:assert/strict";
import test from "node:test";

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListeners: () => listeners.size > 0,
    fire: (...args) => [...listeners].forEach((fn) => fn(...args)),
  };
}
const open = new Set([1, 2]);
const tabUpdates = [];
const windowUpdates = [];
globalThis.chrome = {
  runtime: {
    id: "self",
    onMessage: event(),
    onInstalled: event(),
    onStartup: event(),
    getURL: (path) => "chrome-extension://self/" + path,
    getContexts: async () => [],
    sendMessage: async () => undefined,
  },
  tabs: {
    get: async (tabId) => {
      if (!open.has(tabId)) throw new Error("No tab with id " + tabId);
      return { id: tabId, windowId: 3, active: false, url: "https://login.test/" };
    },
    update: async (tabId, props) => {
      tabUpdates.push([tabId, props]);
      return {};
    },
    query: async () => [],
    onRemoved: event(),
    onUpdated: event(),
    onActivated: event(),
    onReplaced: event(),
    onCreated: event(),
  },
  windows: {
    get: async () => ({ id: 3, focused: false, state: "normal" }),
    update: async (windowId, props) => {
      windowUpdates.push([windowId, props]);
      return {};
    },
    onFocusChanged: event(),
    onRemoved: event(),
  },
  notifications: {
    create: async () => "",
    clear: async () => true,
    onClicked: event(),
    onButtonClicked: event(),
  },
  webNavigation: { onCommitted: event() },
  debugger: { sendCommand: async () => ({}), onEvent: event(), onDetach: event() },
  scripting: { executeScript: async () => [] },
  action: {
    setBadgeText: async () => {},
    setTitle: async () => {},
    setBadgeBackgroundColor: async () => {},
  },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: event(),
  },
};

const { handOffToUser, handleHandoffAnswer, handleHandoffFocus, handoffFor } =
  await import("../dist/native-browser-handoff.js");
const { installEngineListeners } = await import("../dist/native-engine-install.js");
try {
  installEngineListeners();
} catch {
  // Listeners for APIs this stub lacks may throw; the hand-off ones are installed.
}

async function pendingSoon(tabId) {
  for (let i = 0; i < 100 && !handoffFor(tabId); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(handoffFor(tabId), "pending while waiting");
}

async function until(fn, label) {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(fn(), label);
}

test("hand back brings the pending tab forward and the wait stays open", async () => {
  const run = handOffToUser(1, "Please sign in", () => true, undefined, { kind: "auth" });
  await pendingSoon(1);
  tabUpdates.length = 0;
  windowUpdates.length = 0;
  assert.equal(handleHandoffFocus({ kind: "browser.code.handoff-focus", tabId: 1 }), true);
  await until(() => tabUpdates.length > 0, "the tab is activated");
  assert.deepEqual(tabUpdates, [[1, { active: true }]]);
  assert.deepEqual(windowUpdates, [[3, { focused: true }]]);
  assert.ok(handoffFor(1), "still pending: hand back answers nothing");
  assert.equal(
    handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId: 1, answer: "done" }),
    true,
  );
  assert.equal(await run, "done");
});

test("hand back for a tab with nothing pending changes nothing; other frames pass through", async () => {
  tabUpdates.length = 0;
  windowUpdates.length = 0;
  assert.equal(handleHandoffFocus({ kind: "browser.code.handoff-focus", tabId: 2 }), true);
  assert.equal(handleHandoffFocus({ kind: "browser.code.handoff-focus", tabId: "x" }), true);
  assert.equal(handleHandoffFocus({ kind: "something-else", tabId: 1 }), false);
  assert.equal(handleHandoffFocus(null), false);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(tabUpdates, []);
  assert.deepEqual(windowUpdates, []);
});
