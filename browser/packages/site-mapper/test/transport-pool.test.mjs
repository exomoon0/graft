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
function fakeBridge({ tabs = [], sessionHeaderSeenOnCall = Infinity } = {}) {
  const log = [];
  let headerCalls = 0;
  const browser = {
    tabs: async () => tabs,
    attachTab: async (target) => log.push(["attach", target]),
    openTab: async (url) => {
      log.push(["open", url]);
      return { ...fakePage(`opened-${url}`), tabId: 99, id: 99, target: 99 };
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
      return { status: 200, headers: {}, text: "{}" };
    }
    return {};
  };
  const bridge = {
    log,
    headerCalls: () => headerCalls,
    run: async (code) => {
      const body = code.replace(/\nawait __tab\.inspect/, "\nreturn await __tab.inspect");
      return new Function("browser", "__call", `return (async () => { ${body} })()`)(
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
    [
      ["close", 99],
      ["close", 99],
    ],
    "the pooled tab closes from both the store and the opened list (double close is a no-op)",
  );
  assert.deepEqual(globalThis.__siteToApiTabs, {}, "the pool is forgotten");
  // The next call starts a fresh pool rather than reusing the closed tab.
  await page.inPage("https://shop.test/", "1");
  assert.equal(bridge.log.filter(([kind]) => kind === "open").length, 2);
});
