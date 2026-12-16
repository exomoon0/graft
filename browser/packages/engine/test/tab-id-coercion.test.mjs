// Tab helpers accept numeric tab ids and numeric strings (ids read from a URL, dataset or DOM
// attribute) and reject non-ids before touching the browser.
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

const { browserCodeApi } = await import("../dist/code-api.js");
const { closeTabCall } = await import("../dist/code-tab-close.js");
const { trackAgentTab } = await import("../dist/native-browser-tab-cleanup.js");
const { resetTabOwnership } = await import("../dist/native-browser-tab-ownership.js");

function sourceOf(name) {
  const start = browserCodeApi.indexOf(`function ${name}(`);
  const end = browserCodeApi.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, `${name} is in browserCodeApi`);
  return browserCodeApi.slice(start, end + 2);
}

test("__tabId coerces numeric strings and tab objects, rejecting non-ids", () => {
  const tabId = new Function(`${sourceOf("__tabId")}\nreturn __tabId;`)();
  assert.equal(tabId(42), 42);
  assert.equal(tabId("42"), 42);
  assert.equal(tabId(" 42 "), 42);
  assert.equal(tabId({ tabId: "7" }), 7);
  assert.equal(tabId({ target: { tabId: "8" } }), 8);
  assert.equal(tabId({ id: 9 }), 9);
  for (const bad of ["", "  ", "12a", "p1", -1, "1.5", 1.5, null, undefined, {}, NaN])
    assert.equal(tabId(bad), undefined, JSON.stringify(bad));
  assert.match(browserCodeApi, /closeTab: async \(tab\) => \{\s*var id = __tabId\(tab\);/);
  assert.match(browserCodeApi, /moveTab:[\s\S]{0,160}__tabId\(tab\)/);
});

test("closeTabCall accepts a numeric string tab id and closes the owned tab", async () => {
  resetTabOwnership();
  tabs.clear();
  removed.length = 0;
  tabs.set(5, { id: 5, groupId: -1, url: "https://x.com/home" });
  trackAgentTab(5, "chat-str");
  const result = await closeTabCall("chat-str", { tabId: "5" });
  assert.deepEqual(result, { closed: 5 });
  assert.deepEqual(removed, [5]);
  assert.throws(() => closeTabCall("chat-str", { tabId: "p1" }), /INVALID_TARGET/);
});
