// WebMCP in browser_code: page-side detection/calling against fake ModelContexts
// (Chrome 149 navigator / Chrome 150 document shapes) and the realm-side
// page.webmcp surface with its compiled-ability fallback. No Chrome, no network:
// inspect() is faked by serializing the page-side function into a page realm,
// exactly how the real runtime ships it.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { browserMediaChallengesApi } from "../dist/code-api-media-challenges.js";

let pageGlobals = {};

function runInPage(fn, arg) {
  const context = vm.createContext({
    navigator: pageGlobals.navigator ?? {},
    document: pageGlobals.document ?? {},
    window: pageGlobals.window ?? {},
    location: pageGlobals.location ?? { href: "" },
    setTimeout,
    clearTimeout,
  });
  const call =
    arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
  return vm.runInContext(call, context);
}

function realmPage() {
  const context = vm.createContext({
    browser: {
      page: () => ({
        inspect: async (fn, arg) => runInPage(fn, arg),
      }),
    },
    __call: async () => [],
    __key: (target) => String(target),
    __controlsList: async () => [],
    __batch: async () => ({}),
    __dismissOverlays: async () => ({}),
    __enterSite: async () => ({}),
    __visualMediaTap: () => ({}),
    __extendPageVisualMediaClaws: (target, base) => base,
    __challenges: async () => [],
    __pick: async () => ({}),
    bu: {
      signIn: async () => ({}),
      fillProfile: async () => ({}),
      fillCode: async () => ({}),
    },
  });
  vm.runInContext(browserMediaChallengesApi, context);
  const extend = vm.runInContext("__extendPageControls", context);
  return extend("t1", {});
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("no ModelContext: detection reports unavailable with the Chrome gate named, and detect() adds fallback + precedence", async () => {
  pageGlobals = { navigator: {}, document: {} };
  const page = realmPage();
  const detected = plain(await page.webmcp.detect());
  assert.equal(detected.available, false);
  assert.equal(detected.apiPresent, false);
  assert.equal(detected.source, null);
  assert.deepEqual(detected.tools, []);
  assert.match(detected.note, /Chrome-gated/);
  assert.match(detected.precedence, /native page WebMCP tool > compiled/);
  assert.match(detected.fallback, /site\.run\(name, inputs\)/);
});

test("document.modelContext (Chrome 150+) wins over navigator, and schemas/titles/hints survive listing", async () => {
  const fromDocument = {
    name: "search_products",
    title: "Search products",
    description: "Search the catalog",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true },
    window: undefined,
  };
  pageGlobals = {
    navigator: { modelContext: { getTools: () => [{ name: "from_navigator" }] } },
    document: { modelContext: { getTools: () => [fromDocument] } },
    window: {},
  };
  const page = realmPage();
  const listed = plain(await page.webmcp.list());
  assert.equal(listed.available, true);
  assert.equal(listed.source, "document");
  assert.equal(listed.tools[0].name, "search_products");
  assert.equal(listed.tools[0].title, "Search products");
  assert.deepEqual(Object.keys(listed.tools[0].inputSchema.properties), ["query"]);
  assert.deepEqual(listed.tools[0].annotations, { readOnlyHint: true });
  assert.equal("fallback" in listed, false);
});

test("navigator.modelContext alone (Chrome 149 origin trial) is detected as source navigator", async () => {
  pageGlobals = {
    navigator: { modelContext: { getTools: async () => [{ name: "echo", description: "Echo" }] } },
    document: {},
    window: {},
  };
  const page = realmPage();
  const listed = plain(await page.webmcp.list());
  assert.equal(listed.source, "navigator");
  assert.equal(listed.tools[0].name, "echo");
});

test("a context without getTools (registered tools not enumerable) is present but unavailable", async () => {
  pageGlobals = {
    navigator: {},
    document: { modelContext: { registerTool: () => {} } },
    window: {},
  };
  const page = realmPage();
  const listed = plain(await page.webmcp.list());
  assert.equal(listed.available, false);
  assert.equal(listed.apiPresent, true);
  assert.equal(listed.source, "document");
});

test("call runs tool.execute (current spec shape) and tryCall prefers native over the fallback", async () => {
  const seen = [];
  pageGlobals = {
    navigator: {},
    document: {
      modelContext: {
        getTools: () => [
          {
            name: "search_products",
            execute: async (input) => {
              seen.push(input);
              return { hits: [input.query] };
            },
          },
        ],
      },
    },
    window: {},
  };
  const page = realmPage();
  const called = plain(await page.webmcp.call("search_products", { query: "mug" }));
  assert.deepEqual(called, {
    available: true,
    source: "document",
    name: "search_products",
    result: { hits: ["mug"] },
  });
  let fallbackRan = false;
  const tried = plain(
    await page.webmcp.tryCall("search_products", { query: "lamp" }, async () => {
      fallbackRan = true;
      return "compiled";
    }),
  );
  assert.equal(tried.via, "webmcp");
  assert.deepEqual(tried.result, { hits: ["lamp"] });
  assert.equal(fallbackRan, false);
  assert.deepEqual(plain(seen), [{ query: "mug" }, { query: "lamp" }]);
});

test("call still runs the legacy executeTool(tool, JSON) fixture shape", async () => {
  pageGlobals = {
    navigator: {
      modelContext: {
        getTools: () => [{ name: "echo", description: "Echo input", window: undefined }],
        executeTool: (item, input) => JSON.parse(input),
      },
    },
    document: {},
    window: {},
  };
  const page = realmPage();
  const called = plain(await page.webmcp.call("echo", { a: 1 }));
  assert.deepEqual(called.result, { a: 1 });
  assert.equal(called.source, "navigator");
});

test("tryCall falls back to the compiled ability when native is unavailable, missing, or errored", async () => {
  const page = realmPage();
  const fallback = async (input) => ({ compiled: input });

  pageGlobals = { navigator: {}, document: {}, window: {} };
  const unavailable = plain(await page.webmcp.tryCall("search", { q: "mug" }, fallback));
  assert.equal(unavailable.via, "fallback");
  assert.equal(unavailable.webmcpError, "WEBMCP_UNAVAILABLE");
  assert.deepEqual(unavailable.result, { compiled: { q: "mug" } });

  pageGlobals = {
    navigator: {},
    document: { modelContext: { getTools: () => [{ name: "other" }] } },
    window: {},
  };
  const missing = plain(await page.webmcp.tryCall("search", { q: "mug" }, fallback));
  assert.equal(missing.via, "fallback");
  assert.match(missing.webmcpError, /tool not found/);

  pageGlobals = {
    navigator: {},
    document: {
      modelContext: {
        getTools: () => [
          {
            name: "search",
            execute: async () => {
              throw new Error("page exploded");
            },
          },
        ],
      },
    },
    window: {},
  };
  const errored = plain(await page.webmcp.tryCall("search", { q: "mug" }, fallback));
  assert.equal(errored.via, "fallback");
  assert.match(errored.webmcpError, /page exploded/);
});

test("listing enforces tool-count and byte bounds, dedupes names, and counts drops", async () => {
  const many = Array.from({ length: 150 }, (_, index) => ({
    name: `tool_${index}`,
    description: "d".repeat(1000),
  }));
  many.push(
    { name: "tool_0", description: "duplicate" },
    { name: 42 },
    { description: "nameless" },
  );
  pageGlobals = {
    navigator: {},
    document: { modelContext: { getTools: () => many } },
    window: {},
    location: { href: "https://shop.example.test/list" },
  };
  const page = realmPage();
  const listed = plain(await page.webmcp.list());
  assert.equal(listed.available, true);
  assert.ok(listed.tools.length <= 100);
  assert.ok(JSON.stringify(listed.tools).length <= 32768 + 4000);
  assert.equal(listed.truncated, true);
  assert.ok(listed.droppedTools >= 50);
  assert.equal(new Set(listed.tools.map((tool) => tool.name)).size, listed.tools.length);
  assert.match(listed.contextKey, /document@https:\/\/shop\.example\.test\/list/);
});

test("a call pinned to a stale context (navigation since listing) is refused", async () => {
  pageGlobals = {
    navigator: {},
    document: {
      modelContext: {
        getTools: () => [{ name: "echo", execute: async () => "ran" }],
      },
    },
    window: {},
    location: { href: "https://shop.example.test/before" },
  };
  const page = realmPage();
  const listed = plain(await page.webmcp.list());
  pageGlobals.location.href = "https://shop.example.test/after";
  const stale = plain(await page.webmcp.call("echo", {}, { contextKey: listed.contextKey }));
  assert.equal(stale.error, "WEBMCP_CONTEXT_CHANGED");
  const fresh = plain(
    await page.webmcp.call(
      "echo",
      {},
      { contextKey: listed.contextKey.replace("before", "after") },
    ),
  );
  assert.equal(fresh.result, "ran");
});

test("tryCall falls back when the page navigates between its list and its call", async () => {
  let reads = 0;
  pageGlobals = {
    navigator: {},
    document: {
      modelContext: {
        getTools: () => {
          reads += 1;
          if (reads === 1) pageGlobals.location.href = "https://shop.example.test/navigated";
          return [{ name: "echo", execute: async () => "ran" }];
        },
      },
    },
    window: {},
    location: { href: "https://shop.example.test/start" },
  };
  const page = realmPage();
  const tried = plain(await page.webmcp.tryCall("echo", {}, async () => "compiled"));
  assert.equal(tried.via, "fallback");
  assert.equal(tried.webmcpError, "WEBMCP_CONTEXT_CHANGED");
  assert.equal(tried.result, "compiled");
});

test("tryCall without a fallback reports via none with the compiled-ability route named; call errors never throw", async () => {
  pageGlobals = { navigator: {}, document: {}, window: {} };
  const page = realmPage();
  const none = plain(await page.webmcp.tryCall("search", { q: "x" }));
  assert.equal(none.via, "none");
  assert.equal(none.error, "WEBMCP_UNAVAILABLE");
  assert.match(none.note, /site\.run\(name, i\)/);

  const called = plain(await page.webmcp.call("search", { q: "x" }));
  assert.equal(called.available, false);
  assert.equal(called.error, "WEBMCP_UNAVAILABLE");
});
