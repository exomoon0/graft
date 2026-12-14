// Graft's own reads of a page run in an isolated world: same DOM, separate JS globals. A page that
// wraps document.getElementById (or any DOM method) to catch automation never sees them, and none
// of our helper names can show up in one of its Error stacks. Two vm contexts stand in for the two
// worlds: the "page" world has trapped DOM methods, the isolated one sees the bare document.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const calls = [];
let route = () => ({});
globalThis.chrome = {
  debugger: {
    sendCommand: async (debuggee, method, params = {}) => {
      calls.push({ debuggee, method, params });
      return route(method, params, debuggee);
    },
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
  },
  tabs: { onRemoved: { addListener() {} } },
  runtime: { onInstalled: { addListener() {} } },
};

const { evalIsolated, isolatedContext, forgetIsolatedWorld, ISOLATED_WORLD_NAME } =
  await import("../dist/cdp/isolated-world.js");
const { pageFingerprint } = await import("../dist/native-browser-navigation.js");
const { probeChallenge, armIfProtected, resetChallengeProbe, CHALLENGE_PROBE_EXPRESSION } =
  await import("../dist/native-browser-challenge-page.js");
const { humanOn } = await import("../dist/native-browser-human-input.js");
const { browserDataApi } = await import("../dist/code-api-data.js");
const { browserReadApi } = await import("../dist/code-api-read.js");
const { browserFastApi } = await import("../dist/code-api-page.js");
const readers = await import("../dist/page-readers.js");

const plain = (value) => JSON.parse(JSON.stringify(value));

function reset(next) {
  calls.length = 0;
  route = next;
}

// A page whose own scripts trap DOM lookups and record who called them.
function twoWorlds(html, pageGlobals = {}) {
  const { window, document } = parseHTML(html);
  const trapped = [];
  const trap = (name) =>
    function (...args) {
      trapped.push({ name, stack: new Error().stack });
      return Object.getPrototypeOf(document)[name].apply(document, args);
    };
  const pageDocument = Object.create(document, {
    getElementById: { value: trap("getElementById") },
    getElementsByClassName: { value: trap("getElementsByClassName") },
    querySelector: { value: trap("querySelector") },
    querySelectorAll: { value: trap("querySelectorAll") },
  });
  const pageWindow = { document: pageDocument, location: { href: "https://shop.test/p?id=1" } };
  for (const [name, value] of Object.entries(pageGlobals))
    Object.defineProperty(pageWindow, name, {
      get() {
        trapped.push({ name: "window." + name, stack: new Error().stack });
        return value;
      },
    });
  pageWindow.window = pageWindow;
  const page = vm.createContext(pageWindow);
  const isolated = vm.createContext({
    document,
    window: {},
    location: { href: "https://shop.test/p?id=1" },
    URL,
    JSON,
    performance: { now: () => 0 },
  });
  isolated.window = isolated;
  void window;
  return { page, isolated, trapped };
}

test("evalIsolated makes one world per tab with an empty name, and never enables Runtime", async () => {
  forgetIsolatedWorld(5);
  reset((method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
    return { result: { value: 1 } };
  });
  await evalIsolated({ tabId: 5 }, { expression: "1" }, { ms: 1_000 });
  await evalIsolated({ tabId: 5 }, { expression: "2" }, { ms: 1_000 });
  const made = calls.filter((call) => call.method === "Page.createIsolatedWorld");
  assert.equal(made.length, 1, "the world is cached per tab");
  assert.equal(made[0].params.worldName, "");
  assert.equal(ISOLATED_WORLD_NAME, "");
  assert.deepEqual(
    calls.filter((call) => call.method === "Runtime.evaluate").map((call) => call.params.contextId),
    [77, 77],
  );
  assert.ok(!calls.some((call) => /^Runtime\.(enable|runIfWaitingForDebugger)$/.test(call.method)));
});

test("a world a navigation dropped is made again and the read runs once more", async () => {
  forgetIsolatedWorld(6);
  let next = 10;
  let evaluated = 0;
  reset((method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: next++ };
    evaluated += 1;
    if (evaluated === 1) throw new Error("Cannot find context with specified id");
    return { result: { value: "ok" } };
  });
  const answer = await evalIsolated({ tabId: 6 }, { expression: "x" }, { ms: 1_000 });
  assert.equal(answer.result.value, "ok");
  const contexts = calls
    .filter((c) => c.method === "Runtime.evaluate")
    .map((c) => c.params.contextId);
  assert.deepEqual(contexts, [10, 11]);
  assert.equal(await isolatedContext({ tabId: 6 }), 11);
});

test("a page with no isolated worlds is still read, from its own world", async () => {
  forgetIsolatedWorld(7);
  reset((method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
    if (method === "Page.createIsolatedWorld") throw new Error("not allowed");
    return { result: { value: 3 } };
  });
  const answer = await evalIsolated({ tabId: 7 }, { expression: "3" }, { ms: 1_000 });
  assert.equal(answer.result.value, 3);
  assert.equal(calls.find((c) => c.method === "Runtime.evaluate").params.contextId, undefined);
});

// Routes Runtime.evaluate to the isolated vm when aimed at its context, else to the page vm.
function worldRouter(worlds) {
  return (method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 900 };
    if (method !== "Runtime.evaluate") return {};
    const context = params.contextId === 900 ? worlds.isolated : worlds.page;
    return { result: { value: vm.runInContext(params.expression, context) } };
  };
}

test("engine DOM reads never touch the page's trapped DOM methods", async () => {
  forgetIsolatedWorld(8);
  resetChallengeProbe();
  const worlds = twoWorlds(
    "<html><head><title>Shop</title></head><body><main><p>Hello</p></main></body></html>",
  );
  reset(worldRouter(worlds));
  const print = await pageFingerprint({ tabId: 8 });
  assert.match(String(print), /shop\.test/);
  await probeChallenge({ tabId: 8 });
  assert.deepEqual(worlds.trapped, []);
});

test("page.data() reads the DOM in the isolated world, and page-only globals anonymously", async () => {
  const html =
    '<html><head><script id="__NEXT_DATA__" type="application/json">{"props":{"items":[{"id":1,"name":"a"}]}}</script>' +
    '<script type="application/ld+json">{"@type":"Product","name":"Lamp"}</script>' +
    "<script>window.__NUXT__ = {state: 1}</script></head><body></body></html>";
  const worlds = twoWorlds(html, { __NUXT__: { state: { cart: [{ sku: "x" }] } } });
  const sandbox = vm.createContext({ JSON, Object, Array, String, Number, Math, Date });
  vm.runInContext(browserDataApi, sandbox);
  const isolatedCalls = [];
  const pageCalls = [];
  const base = {
    peek: async (expression) => (
      isolatedCalls.push(expression),
      vm.runInContext(expression, worlds.isolated)
    ),
    inspect: async (expression) => (
      pageCalls.push(expression),
      vm.runInContext(expression, worlds.page)
    ),
  };
  const data = await vm.runInContext("__pageData", sandbox)(base, {});
  assert.deepEqual(plain(data.nextData), { props: { items: [{ id: 1, name: "a" }] } });
  assert.equal(data.jsonLd[0].name, "Lamp");
  assert.deepEqual(plain(data.__NUXT__), { state: { cart: [{ sku: "x" }] } });
  assert.equal(isolatedCalls.length, 1);
  assert.match(isolatedCalls[0], /__readPageData/);
  // One page-world call, only for the global the inline script named, with no helper name in it.
  assert.equal(pageCalls.length, 1);
  assert.doesNotMatch(pageCalls[0], /__read|document\.|function\s+[\w$]+\s*\(/);
  // The page saw its own getter, never a DOM lookup, and its stack names nothing of ours.
  assert.deepEqual(
    worlds.trapped.map((t) => t.name),
    ["window.__NUXT__"],
  );
  // Only the frames inside the page world: a real CDP call has no caller frames beyond it.
  for (const { stack } of worlds.trapped)
    assert.doesNotMatch(
      stack.split("at Script.runInContext")[0],
      /__readPageData|__pageData|__read/,
    );
});

test("a page with no page-only globals costs no page-world call at all", async () => {
  const worlds = twoWorlds(
    '<html><head><script id="__NEXT_DATA__" type="application/json">{"a":1}</script></head><body></body></html>',
  );
  const sandbox = vm.createContext({ JSON, Object, Array, String, Number, Math, Date });
  vm.runInContext(browserDataApi, sandbox);
  let pageCalls = 0;
  const base = {
    peek: async (expression) => vm.runInContext(expression, worlds.isolated),
    inspect: async () => (pageCalls++, {}),
  };
  const summary = await vm.runInContext("__pageData", sandbox)(base, { summary: true });
  assert.deepEqual(plain(Object.keys(summary.sources)), ["nextData"]);
  assert.deepEqual(plain(summary.urlParams), ["id"]);
  assert.equal(pageCalls, 0);
  assert.deepEqual(worlds.trapped, []);
});

test("page.read's one batch runs isolated and keeps the page data", async () => {
  const worlds = twoWorlds(
    '<html><head><title>T</title><script id="__NEXT_DATA__" type="application/json">{"b":2}</script></head><body><main><h1>Hi</h1></main></body></html>',
  );
  const sandbox = vm.createContext({ JSON, Object, Array, String, Number, Math, Date, Promise });
  vm.runInContext(browserDataApi, sandbox);
  vm.runInContext(browserReadApi, sandbox);
  const seen = [];
  const base = {
    peek: async (expression) => {
      seen.push("isolated");
      return vm.runInContext(
        expression.replace(/fns\.wait\([^)]*\)/, "Promise.resolve({settled: true})"),
        worlds.isolated,
      );
    },
    inspect: async () => (seen.push("page"), {}),
  };
  const call = vm.runInContext("__readBatchCall", sandbox);
  const batch = await call(base, { expand: false }, 40000, true, 0).catch((error) => ({ error }));
  if (batch.error) {
    // linkedom lacks some layout APIs the full batch uses; the routing is what is checked here.
    assert.deepEqual(seen, ["isolated"]);
    return;
  }
  assert.deepEqual(plain(batch.data.nextData), { b: 2 });
  assert.ok(!seen.includes("page"));
  assert.deepEqual(worlds.trapped, []);
});

test("helpers that must run in the page's world lose their names first", () => {
  const source = browserFastApi;
  const all = source;
  const start = all.search(/function __anonymous\(/);
  assert.ok(start >= 0);
  const end = all.indexOf("\n}\n", start) + 2;
  const sandbox = vm.createContext({});
  vm.runInContext(all.slice(start, end), sandbox);
  const anonymous = vm.runInContext("__anonymous", sandbox);
  const expression =
    "(" + readers.__pageRequest.toString() + ")(" + JSON.stringify({ url: "/x" }) + ")";
  assert.match(expression, /function __pageRequest\(/);
  const renamed = anonymous(expression);
  assert.doesNotMatch(renamed, /__pageRequest/);
  assert.ok(new vm.Script(renamed));
});

test("Turnstile, Akamai, AWS WAF, Kasada, DataDome and PerimeterX each arm human input", async () => {
  const pages = {
    cloudflare:
      '<div class="cf-turnstile" data-sitekey="x"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>',
    akamai: '<script src="/akam/13/7a1b2c"></script>',
    "aws-waf": '<script src="https://abc.token.awswaf.com/abc/challenge.js"></script>',
    kasada: '<script src="/149e/ips.js?x=1"></script><script>window.KPSDK={}</script>',
    datadome: '<script src="https://js.datadome.co/tags.js"></script>',
    perimeterx: '<div id="px-captcha"></div>',
  };
  let tab = 100;
  for (const [vendor, body] of Object.entries(pages)) {
    tab += 1;
    forgetIsolatedWorld(tab);
    resetChallengeProbe();
    const worlds = twoWorlds(`<html><head><title>Shop</title></head><body>${body}</body></html>`);
    reset(worldRouter(worlds));
    assert.equal(humanOn(tab), false);
    await armIfProtected({ tabId: tab });
    assert.equal(humanOn(tab), true, vendor + " arms human input");
    const probe = await probeChallenge({ tabId: tab });
    assert.ok(probe.vendors.includes(vendor), vendor + ": " + probe.vendors.join(","));
    assert.deepEqual(worlds.trapped, [], vendor + " probe stays out of the page world");
  }
});

test("a Cloudflare interstitial is a challenge; a plain page arms nothing", async () => {
  const check = (html) => {
    const { document } = parseHTML(html);
    return vm.runInContext(CHALLENGE_PROBE_EXPRESSION, vm.createContext({ document }));
  };
  assert.equal(
    check("<html><head><title>Just a moment...</title></head><body></body></html>").challenge,
    true,
  );
  const quiet = check("<html><head><title>Docs</title></head><body><p>Hi</p></body></html>");
  assert.deepEqual(JSON.parse(JSON.stringify(quiet)), { challenge: false, vendors: [] });
  forgetIsolatedWorld(200);
  resetChallengeProbe();
  const worlds = twoWorlds("<html><head><title>Docs</title></head><body><p>Hi</p></body></html>");
  reset(worldRouter(worlds));
  await armIfProtected({ tabId: 200 });
  assert.equal(humanOn(200), false);
});

test("no overlay, marker or world we put in a page carries a branded name", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const dirs = [
    new URL("../src/", import.meta.url),
    // The notification hook is the one extension script injected into pages now (the orb is gone).
    new URL("../../../../apps/chrome-extension/src/page-tools/", import.meta.url),
  ];
  const branded =
    /data-(graft|ux|uxb|aeon|browserkit)-[a-z]|id=["']?(graft|aeon|browserkit)-|getElementById\(["'](graft|browserkit)-|worldName:\s*["'][^"']*(graft|browserkit)/;
  for (const dir of dirs)
    for (const name of await readdir(dir, { recursive: true })) {
      if (!/\.ts$/.test(name)) continue;
      const source = await readFile(new URL(name, dir), "utf8");
      assert.doesNotMatch(source, branded, name);
    }
  const { OVERLAY_ATTR } = await import("../dist/cursor-mark.js");
  assert.doesNotMatch(OVERLAY_ATTR, /graft|browserkit|aeon|ux/i);
});

test("a locator read keeps its recursive resolver after the helper names are stripped", async () => {
  const { browserPlaywrightApi } = await import("../dist/code-api-playwright.js");
  const slice = (source, name) => {
    const start = source.search(new RegExp(`function ${name}\\(`));
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf("\n}\n", start) + 2);
  };
  const sandbox = vm.createContext({});
  vm.runInContext(slice(browserFastApi, "__anonymous"), sandbox);
  let sent;
  sandbox.browser = { page: () => ({ inspect: (expression) => (sent = expression) }) };
  for (const name of ["__resolveInPage", "__spec", "__locatorRead"])
    vm.runInContext(slice(browserPlaywrightApi, name), sandbox);
  vm.runInContext(
    "__locatorRead(1, {kind: 'css', by: 'css', value: 'b', scopeSpec: {by: 'css', value: '#box'}}, undefined, (found) => found.map((el) => el.textContent))",
    sandbox,
  );
  const expression = vm.runInContext("__anonymous", sandbox)(sent);
  assert.doesNotMatch(expression, /__resolveInPage|__spec|__locatorRead/);
  const { window, document } = parseHTML(
    "<html><body><div id='box'><b>in</b></div><b>out</b></body></html>",
  );
  const world = vm.createContext({
    document,
    window,
    Node: window.Node,
    NodeFilter: window.NodeFilter,
  });
  assert.deepEqual(plain(vm.runInContext(expression, world)), ["in"]);
});

test("a node inside a same-process child frame resolves into that frame's isolated world", async () => {
  const { resolveNodeIsolated } = await import("../dist/cdp/isolated-world.js");
  forgetIsolatedWorld(300);
  reset((method, params) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "top" }, childFrames: [{ frame: { id: "child" } }] } };
    if (method === "Page.createIsolatedWorld")
      return { executionContextId: params.frameId === "top" ? 11 : 22 };
    // Chrome hands the child frame's node to the top world too, bound to the wrong document.
    if (method === "DOM.resolveNode")
      return { object: { objectId: params.executionContextId === 22 ? "in-child" : "in-top" } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: params.objectId === "in-child" } };
    return {};
  });
  const node = await resolveNodeIsolated({ tabId: 300 }, { backendNodeId: 7 });
  assert.equal(node.object.objectId, "in-child");
  assert.ok(
    calls.some(
      (call) => call.method === "Runtime.releaseObject" && call.params.objectId === "in-top",
    ),
  );
  // A node of the top document stays in the top world: one resolve, one check.
  forgetIsolatedWorld(300);
  reset((method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "top" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 11 };
    if (method === "DOM.resolveNode") return { object: { objectId: "top-node" } };
    if (method === "Runtime.callFunctionOn") return { result: { value: true } };
    void params;
    return {};
  });
  const own = await resolveNodeIsolated({ tabId: 300 }, { backendNodeId: 8 });
  assert.equal(own.object.objectId, "top-node");
  assert.equal(calls.filter((call) => call.method === "DOM.resolveNode").length, 1);
  const resolves = calls.filter((call) => call.method === "DOM.resolveNode");
  assert.ok(resolves.every((call) => call.params.executionContextId !== undefined));
  const worlds = calls.filter((call) => call.method === "Page.createIsolatedWorld");
  assert.ok(worlds.every((call) => call.params.worldName === ISOLATED_WORLD_NAME));
  forgetIsolatedWorld(300);
});
