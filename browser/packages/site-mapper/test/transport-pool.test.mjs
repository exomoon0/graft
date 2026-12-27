// The page transport pooled tab: one tab per origin per session, reused across keyless calls,
// adopted (with duplicate siblings closed) when an earlier process left it behind, and closed
// on release. Pure node: the bridge is a fake that runs the generated cell code against fake
// tabs, exactly like transport.test.mjs; no browser is launched.
import assert from "node:assert/strict";
import test from "node:test";

const { PageTransport } = await import("../dist/runtime/transports.js");

function fakePage(name, origin = "https://shop.test") {
  return {
    name,
    // The cell validates a stored tab with inspect(() => location.origin) and runs the body
    // with inspect(<string>): answer the origin for the first, the tab's name for the second.
    inspect: async (arg) => (typeof arg === "function" ? origin : name),
  };
}

/** A fake bridge: runs the generated cell code with `browser` and `__call` in scope. */
function fakeBridge({ tabs = [], sessionHeaderSeenOnCall = Infinity, failPageCall, onRun } = {}) {
  const log = [];
  let headerCalls = 0;
  let nextId = 99;
  const browser = {
    tabs: async () => tabs,
    attachTab: async (target) => log.push(["attach", target]),
    openTab: async (url, options) => {
      const id = nextId++;
      log.push(["open", url, options]);
      return { ...fakePage(`opened-${url}`), tabId: id, id, target: id };
    },
    closeTab: async (id) => log.push(["close", id]),
  };
  const __call = async (arg) => {
    if (arg?.sessionHeaders) {
      headerCalls += 1;
      return { headers: headerCalls >= sessionHeaderSeenOnCall ? { "x-app-api-key": "k" } : {} };
    }
    if (arg?.pageCall) {
      log.push(["pageCall", arg.pageCall.target]);
      if (failPageCall) throw failPageCall;
      return { status: 200, headers: {}, text: "{}" };
    }
    return {};
  };
  const bridge = {
    log,
    headerCalls: () => headerCalls,
    run: async (code) => {
      if (onRun) return onRun(code);
      const lines = code.trim().split("\n");
      lines[lines.length - 1] = "return " + lines[lines.length - 1];
      return new Function("browser", "__call", `return (async () => { ${lines.join("\n")} })()`)(
        browser,
        __call,
      );
    },
    status: async () => ({ browsers: 1 }),
    close: () => undefined,
  };
  return bridge;
}

const KEYLESS_CALL = {
  target: undefined,
  request: {
    url: "https://shop.test/api/list",
    method: "GET",
    headers: {},
    pageHeaders: ["x-app-api-key"],
  },
  auth: [],
  via: "fetch",
  crossSite: false,
};

test("keyless page calls reuse the one pooled tab instead of opening one per call", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const bridge = fakeBridge({ tabs: [], sessionHeaderSeenOnCall: 2 });
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  await page.pageCall("https://shop.test/", KEYLESS_CALL);
  await page.pageCall("https://shop.test/", KEYLESS_CALL);
  await page.pageCall("https://shop.test/", KEYLESS_CALL);
  const opens = bridge.log.filter(([kind]) => kind === "open");
  assert.equal(opens.length, 1, `expected one pooled tab, got ${JSON.stringify(bridge.log)}`);
  const targets = bridge.log.filter(([kind]) => kind === "pageCall").map(([, t]) => t);
  assert.deepEqual(targets, [99, 99, 99], "every call ran in the same pooled tab");
  assert.ok(bridge.headerCalls() >= 1, "the keyless path was actually exercised");
});

test("a pooled tab left by an earlier process is adopted and its duplicates closed", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const pooled = {
    ...fakePage("pooled"),
    url: "https://shop.test/",
    mine: true,
    active: false,
    target: 7,
    tabId: 7,
    id: 7,
  };
  const duplicate = { ...pooled, target: 8, tabId: 8, id: 8, name: "duplicate" };
  const userTab = {
    ...fakePage("user"),
    url: "https://shop.test/other",
    mine: false,
    active: true,
    target: 9,
    tabId: 9,
    id: 9,
  };
  const bridge = fakeBridge({ tabs: [userTab, pooled, duplicate] });
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  const result = await page.inPage("https://shop.test/", "1");
  assert.equal(result, "pooled");
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "open"),
    [],
    "no new tab was opened",
  );
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "attach"),
    [["attach", 7]],
    "the pooled tab was adopted, not the user's active tab",
  );
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "close"),
    [["close", 8]],
    "the duplicate pooled sibling closed; the user's tab did not",
  );
});

test("release closes the pooled tabs and forgets them", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const bridge = fakeBridge({ tabs: [] });
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  await page.inPage("https://shop.test/", "1");
  assert.equal(bridge.log.filter(([kind]) => kind === "open").length, 1);
  await page.releaseIdle();
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "close"),
    [["close", 99]],
    "the pooled tab closes once (deduplicated across store and opened list)",
  );
  assert.deepEqual(globalThis.__siteToApiTabs, {}, "the pool is forgotten");
  assert.deepEqual(globalThis.__abilityOpened, [], "the opened list is cleared");
  // The next call starts a fresh pool rather than reusing the closed tab.
  await page.inPage("https://shop.test/", "1");
  assert.equal(bridge.log.filter(([kind]) => kind === "open").length, 2);
});

test("pageCall never navigates, attaches, focuses, or closes a user's active tab on the same origin", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const userTab = {
    name: "user-product",
    url: "https://shop.test/en/p/billy-bookcase/",
    title: "BILLY Bookcase",
    content: "product-details-dom",
    mine: false,
    active: true,
    target: 42,
    tabId: 42,
    id: 42,
    inspect: async () => {
      throw new Error("user tab must never be inspected");
    },
    navigate: async () => {
      throw new Error("user tab must never be navigated");
    },
  };
  const bridge = fakeBridge({ tabs: [userTab] });
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  await page.pageCall("https://shop.test/", KEYLESS_CALL);
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "attach"),
    [],
    "user tab was never attached",
  );
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "open"),
    [["open", "https://shop.test/", { newTab: true, background: true, present: false }]],
    "opened an isolated background tab with newTab/background/present:false",
  );
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "pageCall"),
    [["pageCall", 99]],
    "pageCall ran in the isolated tab, not the user's tab",
  );
  assert.equal(userTab.url, "https://shop.test/en/p/billy-bookcase/");
  assert.equal(userTab.title, "BILLY Bookcase");
  assert.equal(userTab.content, "product-details-dom");
  assert.equal(userTab.active, true);
  // Release must never close the user's tab either, even if it somehow appeared in the pool.
  globalThis.__siteToApiTabs["https://user.test"] = userTab;
  await page.releaseIdle();
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "close"),
    [["close", 99]],
    "only the pool-owned tab closed; the user's tab was untouched",
  );
});

test("a failing pageCall immediately closes the tab it created and leaves no leaks", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const userTab = {
    name: "user-product",
    url: "https://shop.test/item/123",
    mine: false,
    active: true,
    target: 42,
    tabId: 42,
    id: 42,
  };
  const bridge = fakeBridge({
    tabs: [userTab],
    failPageCall: new Error("NETWORK: simulated timeout"),
  });
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  await assert.rejects(
    () => page.pageCall("https://shop.test/", KEYLESS_CALL),
    /simulated timeout/,
  );
  assert.deepEqual(
    bridge.log.filter(([kind]) => kind === "close"),
    [["close", 99]],
    "the newly opened tab was closed immediately on failure",
  );
  assert.deepEqual(globalThis.__siteToApiTabs, {});
  assert.deepEqual(globalThis.__abilityOpened, []);
  assert.equal(userTab.url, "https://shop.test/item/123");
});

test("aborting a pageCall cancels cleanly, releases pooled tabs, and removes abort listeners", async () => {
  delete globalThis.__siteToApiTabs;
  delete globalThis.__abilityOpened;
  const controller = new AbortController();
  let removed = 0;
  let added = 0;
  const origAdd = controller.signal.addEventListener.bind(controller.signal);
  const origRemove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => {
    added += 1;
    return origAdd(...args);
  };
  controller.signal.removeEventListener = (...args) => {
    removed += 1;
    return origRemove(...args);
  };

  let releaseRun;
  const bridge = {
    log: [],
    status: async () => ({ browsers: 1 }),
    close: () => undefined,
    run: async (code) => {
      if (code.trim().endsWith("true")) {
        bridge.log.push(["release"]);
        return true;
      }
      return new Promise((resolve) => {
        releaseRun = () => resolve({ status: 200, headers: {}, text: "{}" });
      });
    },
  };
  const page = new PageTransport(async () => bridge, "site-to-api", 0);
  const pending = page.pageCall("https://shop.test/", KEYLESS_CALL, controller.signal);
  await Promise.resolve();
  controller.abort(new Error("USER_CANCELLED"));
  await assert.rejects(() => pending, /USER_CANCELLED/);
  assert.deepEqual(bridge.log, [["release"]], "releaseIdle ran on cancellation");
  releaseRun?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(added, 1);
  assert.equal(removed, 1, "abort listener was cleaned up when the underlying run settled");

  // Pre-aborted signal never executes a cell at all.
  const preAborted = new AbortController();
  preAborted.abort(new Error("ALREADY_ABORTED"));
  let ran = false;
  const preBridge = fakeBridge({
    onRun: async (code) => {
      if (!code.includes("browser.closeTab")) ran = true;
      return true;
    },
  });
  const prePage = new PageTransport(async () => preBridge, "site-to-api", 0);
  await assert.rejects(
    () => prePage.pageCall("https://shop.test/", KEYLESS_CALL, preAborted.signal),
    /ALREADY_ABORTED/,
  );
  assert.equal(ran, false, "pre-aborted call did not execute browser cell");
});
