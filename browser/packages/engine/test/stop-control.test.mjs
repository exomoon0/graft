// One-click Stop releases a controlled tab cleanly; restricted pages fail fast with PROTECTED_UI.
import assert from "node:assert/strict";
import test from "node:test";

let attaches = 0;
globalThis.chrome = {
  runtime: { id: "own-extension", getURL: (p) => "chrome-extension://own-extension/" + p },
  storage: {
    local: { get: async () => ({}), set: async () => undefined },
    session: { get: async () => ({}), set: async () => undefined },
  },
  tabs: {
    get: async (id) => ({ id, url: "https://shop.test/checkout", windowId: 1, active: true }),
    onRemoved: { addListener: () => undefined },
    onReplaced: { addListener: () => undefined },
    onActivated: { addListener: () => undefined },
    onCreated: { addListener: () => undefined },
    onUpdated: { addListener: () => undefined },
    onMoved: { addListener: () => undefined },
    onAttached: { addListener: () => undefined },
  },
  windows: { get: async () => ({ focused: true, state: "normal" }) },
  action: { setTitle: async () => undefined, setBadgeText: async () => undefined },
  scripting: { executeScript: async () => [] },
  debugger: {
    attach: async () => {
      attaches += 1;
    },
    detach: async () => undefined,
    sendCommand: async () => ({}),
    onEvent: { addListener: () => undefined },
    onDetach: { addListener: () => undefined },
  },
};

const guard = await import("../dist/native-browser-order-guard.js");
const common = await import("../dist/native-browser-common.js");
const session = await import("../dist/native-browser-session.js");
const cell = await import("../dist/code-runtime-cell.js");
const { readFile } = await import("node:fs/promises");

test("releasing an uncontrolled tab is a fast no-op and Stop aborts cells by tab", async () => {
  assert.equal(await session.releaseBrowserTab(88), false);
  assert.equal(guard.approvedOrderFor(88), undefined);
  const target = { tabId: 4 };
  const cells = [
    { run: { chatId: "c1", cellId: "cell-1", targets: [target] }, opened: new Map(), done: false },
  ];
  const interrupted = [];
  assert.equal(
    cell.cancelForTab(
      cells,
      [],
      4,
      (chatId, cellId) => interrupted.push([chatId, cellId]),
      () => undefined,
    ),
    true,
  );
  assert.deepEqual(interrupted, [["c1", "cell-1"]]);
  const stopSource = await readFile(
    new URL("../src/native-browser-stop.ts", import.meta.url),
    "utf8",
  );
  assert.match(stopSource, /stopTabControl/);
  assert.match(stopSource, /handleHandoffAnswer/);
  assert.match(stopSource, /releaseBrowserTab/);
});

test("restricted pages are refused up front with PROTECTED_UI", async () => {
  assert.equal(common.restrictedPage("chrome://settings"), true);
  assert.equal(common.restrictedPage("chrome-extension://other-extension/popup.html"), true);
  assert.equal(common.restrictedPage("file:///etc/hosts"), true);
  assert.equal(common.restrictedPage("chrome-extension://own-extension/home.html"), false);
  assert.equal(common.restrictedPage("https://shop.test/checkout"), false);
  assert.throws(
    () => common.assertOpenable("chrome://settings"),
    (error) =>
      /^PROTECTED_UI: restricted page/.test(error.message) &&
      common.errorCode(error) === "PROTECTED_UI",
  );
  const original = chrome.tabs.get;
  chrome.tabs.get = async (id) => ({ id, url: "chrome://settings", windowId: 1 });
  try {
    const began = Date.now();
    await assert.rejects(
      () => session.withBrowserDebugger(5, async () => "never"),
      (error) => common.errorCode(error) === "PROTECTED_UI" && /restricted page/.test(error.detail),
    );
    assert.ok(Date.now() - began < 200, "failed immediately, no attach retries");
    assert.equal(attaches, 0, "never tried chrome.debugger.attach on a restricted page");
  } finally {
    chrome.tabs.get = original;
  }
});
