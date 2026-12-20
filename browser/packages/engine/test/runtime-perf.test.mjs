// Runtime micro-optimizations: the tab-scoped event pump short-circuits tabs with no listeners
// and delivers every event again the instant one attaches; the snapshot / action-directory text
// cache is per frame evaluation only and leaves snapshot output unchanged.
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import test from "node:test";
import vm from "node:vm";

// Minimal fake chrome.debugger: enough for the events module's install and event send path.
const chromeListeners = new Map();
function addListener(path, fn) {
  const list = chromeListeners.get(path) ?? [];
  list.push(fn);
  chromeListeners.set(path, list);
}
function chromeNode(path) {
  return new Proxy(function chromeFn() {}, {
    get(_target, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      if (prop === "addListener") return (fn) => addListener(path, fn);
      if (prop === "removeListener") return () => undefined;
      if (prop === "hasListener") return (fn) => (chromeListeners.get(path) ?? []).includes(fn);
      return chromeNode(path ? `${path}.${prop}` : prop);
    },
    apply() {
      return Promise.resolve({});
    },
  });
}
globalThis.chrome = chromeNode("");
const events = await import("../dist/native-browser-events.js");
const { installEngineListeners } = await import("../dist/native-engine-install.js");
installEngineListeners();
const { browserControlsApi } = await import("../dist/code-api-controls.js");
const { createRootTextCache, clearRootTextCache, rootOwnText, rootInnerText } =
  await import("../dist/observe/root-text-cache.js");
const { readPageScan } = await import("../dist/observe/scan.js");

function target(tabId) {
  return {
    clientInstanceId: "00000000-0000-4000-8000-000000000001",
    browserRunId: "00000000-0000-4000-8000-000000000002",
    tabId,
    tabIncarnation: "00000000-0000-4000-8000-000000000003",
  };
}
let requestSeq = 0;
function request(step) {
  return {
    kind: "browser.operation",
    requestId: `req-${++requestSeq}`,
    operationId: "op",
    toolCallId: "tool",
    chatId: "chat-perf",
    step,
  };
}
function subscribe(tabId, event = "Network.responseReceived") {
  return events.executeBrowserEvent(
    request({ op: "event", action: "subscribe", event, target: target(tabId) }),
    { tabId },
  );
}
function poll(tabId, subscriptionId) {
  return events.executeBrowserEvent(
    request({
      op: "event",
      action: "poll",
      subscriptionId,
      target: target(tabId),
      timeoutMs: 1,
    }),
    { tabId },
  );
}
function dispose(tabId, subscriptionId, event = "Network.responseReceived") {
  return events.executeBrowserEvent(
    request({ op: "event", action: "dispose", subscriptionId, target: target(tabId) }),
    { tabId },
  );
}
function response(tabId, requestId) {
  events.publishBrowserEvent(tabId, "Network.responseReceived", {
    requestId,
    response: { status: 200, url: `https://example.test/${requestId}` },
  });
}

test("event pump skips tabs with no listeners and delivers again right after attach", async () => {
  const quietTab = 9_200_001;
  const activeTab = 9_200_002;
  events.releaseBrowserEvents("chat-perf");
  assert.equal(events.hasBrowserEventSubscribers(quietTab), false);
  assert.equal(events.hasBrowserEventSubscribers(activeTab), false);
  for (let index = 0; index < 200; index += 1) response(quietTab, `quiet-${index}`);
  assert.equal(events.hasBrowserEventSubscribers(quietTab), false);

  const first = await subscribe(quietTab);
  assert.equal(quietTab, 9_200_001);
  assert.equal(events.hasBrowserEventSubscribers(quietTab), true);
  // Only events published after the subscription attaches are delivered; none were dropped.
  for (let index = 0; index < 5; index += 1) response(quietTab, `live-${index}`);
  const drained = await poll(quietTab, first.subscriptionId);
  assert.equal(drained.dropped, 0);
  assert.deepEqual(
    drained.events.map((entry) => entry.params.requestId),
    ["live-0", "live-1", "live-2", "live-3", "live-4"],
  );
  await dispose(quietTab, first.subscriptionId);
  assert.equal(events.hasBrowserEventSubscribers(quietTab), false);

  // Publishing after dispose is a no-op; re-attaching receives the next event immediately.
  for (let index = 0; index < 20; index += 1) response(quietTab, `after-${index}`);
  const second = await subscribe(quietTab);
  response(quietTab, "reattached");
  const next = await poll(quietTab, second.subscriptionId);
  assert.equal(next.dropped, 0);
  assert.deepEqual(
    next.events.map((entry) => entry.params.requestId),
    ["reattached"],
  );
  await dispose(quietTab, second.subscriptionId);
});

test("event pump isolates tabs and keeps other listeners on the same tab alive", async () => {
  const tabA = 9_200_003;
  const tabB = 9_200_004;
  events.releaseBrowserEvents("chat-perf");
  const a1 = await subscribe(tabA);
  const a2 = await subscribe(tabA);
  const b1 = await subscribe(tabB);
  assert.equal(events.hasBrowserEventSubscribers(tabA), true);
  assert.equal(events.hasBrowserEventSubscribers(tabB), true);

  response(tabA, "a-1");
  response(tabB, "b-1");
  response(tabA, "a-2");
  const aDrain = await poll(tabA, a1.subscriptionId);
  const bDrain = await poll(tabB, b1.subscriptionId);
  assert.deepEqual(
    aDrain.events.map((entry) => entry.params.requestId),
    ["a-1", "a-2"],
  );
  assert.equal(aDrain.dropped, 0);
  assert.deepEqual(
    bDrain.events.map((entry) => entry.params.requestId),
    ["b-1"],
  );
  assert.equal(bDrain.dropped, 0);

  await dispose(tabA, a1.subscriptionId);
  assert.equal(events.hasBrowserEventSubscribers(tabA), true);
  response(tabA, "a-3");
  const second = await poll(tabA, a2.subscriptionId);
  assert.deepEqual(
    second.events.map((entry) => entry.params.requestId),
    ["a-1", "a-2", "a-3"],
  );
  await dispose(tabA, a2.subscriptionId);
  await dispose(tabB, b1.subscriptionId);
  assert.equal(events.hasBrowserEventSubscribers(tabA), false);
  assert.equal(events.hasBrowserEventSubscribers(tabB), false);
  eventPumpCleanup();
});

function eventPumpCleanup() {
  events.releaseBrowserEvents("chat-perf");
}

test("root text cache clears explicitly and never falls through innerText to textContent", () => {
  const element = { innerText: "", textContent: "hidden words" };
  const cache = createRootTextCache();
  assert.equal(rootInnerText(element, cache), "");
  assert.equal(rootOwnText(element, cache), "hidden words");
  element.textContent = "changed";
  // Same evaluation sees the cached value until the frame evaluation clears it.
  assert.equal(rootOwnText(element, cache), "hidden words");
  clearRootTextCache(cache);
  assert.equal(rootOwnText(element, cache), "changed");
});

const style = (element) => {
  const inline = element.getAttribute?.("style") ?? "";
  return {
    display: /display\s*:\s*none/.test(inline) ? "none" : "block",
    visibility: /visibility\s*:\s*hidden/.test(inline) ? "hidden" : "visible",
    opacity: "1",
    cursor: /cursor\s*:\s*pointer/.test(inline) ? "pointer" : "auto",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    content: "none",
  };
};

function pageContext(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const element of document.querySelectorAll("*")) {
    element.getBoundingClientRect = () => ({
      width: 100,
      height: 20,
      left: 0,
      top: 0,
      right: 100,
      bottom: 20,
      x: 0,
      y: 0,
    });
  }
  const context = vm.createContext({
    document,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    HTMLIFrameElement: class HTMLIFrameElement {},
    HTMLInputElement: class HTMLInputElement {},
    CSS: { escape: (value) => String(value) },
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: style,
    // Deterministic scan deadline: the fixture is tiny, so the 30 ms clickable budget never fires.
    Date: { now: () => 0 },
  });
  return { document, context };
}

function fakeScanChrome(context, expressions) {
  globalThis.chrome = {
    debugger: {
      sendCommand: async (_debuggee, method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate") {
          expressions.push(params.expression);
          const value = vm.runInContext(params.expression, context);
          return { result: { value } };
        }
        return {};
      },
      attach: async () => undefined,
      detach: async () => undefined,
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
    tabs: { get: async (id) => ({ id, active: true }), onRemoved: { addListener() {} } },
    action: { setBadgeText: async () => undefined },
  };
}

test("snapshot scan keeps identical output across scans and drops stale cached text", async () => {
  const { document, context } = pageContext(`
    <main>
      <h1>Orders</h1>
      <p>Two items ready</p>
      <span id="lbl">Checkout</span>
      <button id="go" aria-labelledby="lbl">Old label</button>
      <div id="card" style="cursor:pointer" onclick="void 0">Apply coupon</div>
      <div style="display:none">Secret hidden text</div>
    </main>
  `);
  const expressions = [];
  fakeScanChrome(context, expressions);
  const first = await readPageScan({ tabId: 9_200_010 });
  assert.equal(first.text, "Orders\nTwo items ready\nCheckout\nOld label\nApply coupon");
  assert.deepEqual(
    JSON.parse(JSON.stringify(first.clickables.map(({ selector, text }) => ({ selector, text })))),
    [{ selector: "#card", text: "Apply coupon" }],
  );
  assert.equal(expressions.length, 1);
  assert.match(expressions[0], /clearRootTextCache/);
  assert.equal(vm.runInContext("typeof __rootTextCache", context), "undefined");

  // A new frame evaluation never sees the previous scan's cached text.
  document.querySelector("#lbl").textContent = "Pay now";
  document.querySelector("p").textContent = "Three items ready";
  const second = await readPageScan({ tabId: 9_200_010 });
  assert.equal(second.text, "Orders\nThree items ready\nPay now\nOld label\nApply coupon");
  assert.deepEqual(
    JSON.parse(JSON.stringify(second.clickables.map(({ selector, text }) => ({ selector, text })))),
    [{ selector: "#card", text: "Apply coupon" }],
  );
  assert.equal(expressions.length, 2);
});

test("action-directory scan caches text for one evaluation only", () => {
  const start = browserControlsApi.indexOf("function __pageControls(");
  const end = browserControlsApi.indexOf("\n// Frames worth reading", start);
  assert.ok(start >= 0 && end > start);
  const source = browserControlsApi.slice(start, end);
  const { document } = pageContext(`
    <button id="save">Save draft</button>
    <a href="/help">Help center</a>
    <input name="email" aria-label="Email" value="a@b.c">
  `);
  const run = new Function(
    "document",
    "getComputedStyle",
    "Event",
    `${source}; return (arg) => __pageControls(arg);`,
  )(document, style, class Event {});
  const list = () => run({ mode: "list", query: "", actions: true, hidden: false, limit: 150 });
  const first = list();
  assert.deepEqual(
    first.map(({ role, label }) => ({ role, label })),
    [
      { role: "button", label: "Save draft" },
      { role: "link", label: "Help center" },
      { role: "textbox", label: "Email" },
    ],
  );
  assert.equal(
    run({ mode: "list", query: "", actions: true, hidden: false, limit: 150 }).length,
    3,
  );
  document.querySelector("#save").textContent = "Publish";
  const second = list();
  assert.equal(second[0].label, "Publish");
});
