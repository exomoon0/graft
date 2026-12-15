// page.atlas() / page.diff() / site.diff() and the bundle GraphQL harvester: the pure builders
// over fixture facets, plus the sandbox glue against a fake page. No Chrome, no network.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const load = (name) => import(pathToFileURL(path.join(dist, name)).href);
const {
  ATLAS_MAX_BYTES,
  atlasDiffOf,
  atlasOf,
  atlasScriptResourcesOf,
  atlasViewportOf,
  gqlRefreshCall,
  harvestGraphqlOf,
  harvestOneOf,
  isRotatedGqlFailure,
} = await load("native-browser-atlas.js");
const { browserAtlasApi } = await load("code-api-atlas.js");
const { browserPosthocNetApi } = await load("code-api-posthoc-net.js");
const { browserSitesApi } = await load("code-api-sites.js");

const OLD_HASH = "a".repeat(64);
const NEW_HASH = "b".repeat(64);
const plain = (value) => JSON.parse(JSON.stringify(value));

const chunkFixture = [
  `const a={operationName:"GetViewer",extensions:{persistedQuery:{version:1,sha256Hash:"${NEW_HASH}"}}};`,
  `const b={queryId:"qk7F9x2LmZ4p",operationName:"GetFeed"};`,
  `const c={operationName:"GetProfile",queryId:"zz12345678AB"};`,
  `fetch('/graphql/zz12345678AB/GetProfile');`,
  `const d={operationName:"Short",queryId:"abc"};`,
  `const e={operationName:"Expr",queryId:"EXPR12345678"};`,
].join("\n");

test("atlasOf stays within the byte budget and keeps only names, paths and keys", () => {
  const secret = "SECRETVALUE";
  const facets = {
    url: `https://x.test/app?token=${secret}#frag`,
    title: "  A   page  ",
    controls: Array.from({ length: 60 }, (_, i) => ({
      role: "button",
      name: `Control number ${i} with a long label`,
    })),
    endpoints: Array.from({ length: 40 }, (_, i) => ({
      method: "get",
      url: `https://x.test/api/items/${i}?token=${secret}`,
      keys: Array.from({ length: 12 }, (_, j) => `key${j}`),
    })),
    gqlOps: Array.from({ length: 30 }, (_, i) => `Operation${i}`),
    stores: [
      { kind: "next", keys: ["props", "buildId"], data: { token: secret } },
      { kind: "apollo", keys: ["ROOT_QUERY"] },
    ],
    fw: ["react", "next"],
    headers: [
      "X-CSRF-Token",
      "authorization",
      `Bearer ${secret}`,
      "x-requested-with",
      "X-CSRF-Token",
    ],
  };
  const atlas = atlasOf(facets);
  const json = JSON.stringify(atlas);
  assert.ok(Buffer.byteLength(json) <= ATLAS_MAX_BYTES, `${Buffer.byteLength(json)} bytes`);
  assert.ok(!json.includes(secret), "no secret value anywhere");
  assert.equal(atlas.url, "https://x.test/app");
  assert.equal(atlas.title, "A page");
  assert.deepEqual(atlas.headers, ["x-csrf-token", "authorization", "x-requested-with"]);
  assert.deepEqual(atlas.stores[0], { kind: "next", keys: ["props", "buildId"] });
  assert.ok(atlas.controls.length >= 1 && atlas.controls.length <= 16);
  assert.ok(atlas.endpoints.every((entry) => !entry.p.includes("?") && !entry.p.includes(secret)));
  assert.deepEqual(atlasOf({}), {});
  assert.deepEqual(atlasOf(null), {});
});

test("atlasDiffOf returns only the delta, capped, with bounded values", () => {
  assert.deepEqual(atlasDiffOf({ a: 1 }, { a: 1 }), { added: [], removed: [], changed: [] });
  const delta = atlasDiffOf(
    {
      keep: 1,
      gone: "x",
      items: [
        { id: "1", v: 1 },
        { id: "2", v: 2 },
      ],
      text: "a\nb",
    },
    {
      keep: 1,
      fresh: true,
      items: [
        { id: "1", v: 9 },
        { id: "3", v: 3 },
      ],
      text: "a\nc",
    },
  );
  assert.deepEqual(Object.keys(delta).sort(), ["added", "changed", "removed"]);
  assert.deepEqual(plain(delta.added), [
    { path: "fresh", value: true },
    { path: "items[3]", value: { id: "3", v: 3 } },
    { path: "text", value: "c" },
  ]);
  assert.deepEqual(plain(delta.removed), [
    { path: "items[2]", value: { id: "2", v: 2 } },
    { path: "text", value: "b" },
    { path: "gone", value: "x" },
  ]);
  assert.deepEqual(plain(delta.changed), [{ path: "items[1].v", from: 1, to: 9 }]);
  const first = atlasDiffOf(undefined, { many: Array.from({ length: 40 }, (_, i) => i) });
  assert.ok(first.added.length <= 25);
  const long = atlasDiffOf({ s: "x" }, { s: "y".repeat(500) });
  assert.ok(JSON.stringify(long).length < 400, "changed values are bounded");
});

test("the harvester reads pairs, nested persisted hashes and graphql paths, bounded", () => {
  const harvested = harvestGraphqlOf([["chunk.js", chunkFixture]]);
  const byOp = new Map(harvested.map((entry) => [entry.op, entry]));
  assert.deepEqual(byOp.get("GetViewer"), { op: "GetViewer", hash: NEW_HASH });
  assert.deepEqual(byOp.get("GetFeed"), { op: "GetFeed", queryId: "qk7F9x2LmZ4p" });
  // The pair and the /graphql/<id>/<op> path agree on one mapping: no duplicate for GetProfile.
  assert.deepEqual(
    harvested.filter((entry) => entry.op === "GetProfile"),
    [{ op: "GetProfile", queryId: "zz12345678AB" }],
  );
  assert.equal(byOp.has("Short"), false, "a too-short id never harvests");
  assert.equal(byOp.has("Expr"), false, "an EXPR placeholder never harvests");
  // A non-GraphQL path pair in its own text does not qualify.
  const other = harvestGraphqlOf([["u.js", `fetch('/users/zz12345678AB/settings');`]]);
  assert.deepEqual(other, []);
  // Ambiguity: two ids for one operation stay listed but never resolve to one mapping.
  const clash = [
    { op: "Clash", queryId: "aaaaaaaa1111" },
    { op: "Clash", queryId: "bbbbbbbb2222" },
  ];
  assert.equal(harvestOneOf(clash, "Clash"), undefined);
  assert.deepEqual(harvestOneOf(clash, "Missing"), undefined);
  // Caps: results and scanned text are bounded.
  const many = Array.from(
    { length: 160 },
    (_, i) => `op${i}={operationName:"Op${i}",queryId:"id${i}abcdefgh"};`,
  ).join("\n");
  assert.ok(harvestGraphqlOf([["m.js", many]]).length <= 100);
  const far = "const pad=1;".repeat(120000) + chunkFixture;
  assert.equal(
    harvestGraphqlOf([["far.js", far]]).some((entry) => entry.op === "GetViewer"),
    false,
    "past the scan cap",
  );
});

test("the harvester reads minified unquoted webpack pairs in both orders, braces crossed", () => {
  // The live x.com shape: unquoted keys inside an exports object.
  const first = harvestGraphqlOf([
    [
      "api.js",
      'e.exports={queryId:"abc1234567890",operationName:"HomeTimeline",operationType:"query"}',
    ],
  ]);
  assert.deepEqual(first, [{ op: "HomeTimeline", queryId: "abc1234567890" }]);
  const second = harvestGraphqlOf([
    [
      "main.js",
      'e.exports={operationName:"HomeTimeline",queryId:"abc1234567890",operationType:"query"}',
    ],
  ]);
  assert.deepEqual(second, [{ op: "HomeTimeline", queryId: "abc1234567890" }]);
  // Fields separated by a nested object edge the tempered patterns refuse to cross.
  const crossed = harvestGraphqlOf([
    ["bundle.js", 'x={queryId:"abc1234567890",meta:{v:1},operationName:"SearchTimeline"};'],
  ]);
  assert.deepEqual(crossed, [{ op: "SearchTimeline", queryId: "abc1234567890" }]);
  assert.deepEqual(harvestOneOf(crossed, "SearchTimeline"), {
    op: "SearchTimeline",
    queryId: "abc1234567890",
  });
});

test("atlasScriptResourcesOf ranks api/main/bundle chunks ahead of tree order when capped", () => {
  const filler = Array.from({ length: 45 }, (_, i) => ({
    url: `https://cdn.test/chunk${i}.js`,
    type: "Script",
  }));
  const tree = {
    frameTree: {
      frame: { id: "F1", url: "https://x.com/home" },
      resources: [
        ...filler,
        { url: "https://abs.twimg.com/api.bundle.js", type: "Script" },
        { url: "https://abs.twimg.com/main.js", type: "Script" },
      ],
    },
  };
  const ranked = atlasScriptResourcesOf(tree);
  assert.equal(ranked.length, 40, "still capped");
  assert.deepEqual(
    ranked.slice(0, 2).map((entry) => entry.url),
    ["https://abs.twimg.com/api.bundle.js", "https://abs.twimg.com/main.js"],
    "api/main bundles survive the cap ahead of filler chunks",
  );
});

test("rotated-failure detection and call refresh swap only the rotated value", () => {
  assert.equal(isRotatedGqlFailure({ status: 404 }), true);
  assert.equal(isRotatedGqlFailure({ status: 400 }), true);
  assert.equal(
    isRotatedGqlFailure({ body: { errors: [{ message: "PersistedQueryNotFound" }] } }),
    true,
  );
  assert.equal(isRotatedGqlFailure({ error: "unknown queryId" }), true);
  assert.equal(isRotatedGqlFailure({ status: 403, body: "denied" }), false);
  assert.equal(isRotatedGqlFailure({ status: 200, body: { data: {} } }), false);

  const call = Object.freeze({
    url: "https://x.test/graphql",
    method: "POST",
    json: Object.freeze({
      operationName: "GetViewer",
      variables: {},
      extensions: Object.freeze({
        persistedQuery: Object.freeze({ version: 1, sha256Hash: OLD_HASH }),
      }),
    }),
  });
  const refreshed = gqlRefreshCall(call, { op: "GetViewer", hash: NEW_HASH });
  assert.equal(refreshed.json.extensions.persistedQuery.sha256Hash, NEW_HASH);
  assert.equal(call.json.extensions.persistedQuery.sha256Hash, OLD_HASH, "input untouched");
  assert.equal(
    gqlRefreshCall(refreshed, { op: "GetViewer", hash: NEW_HASH }),
    undefined,
    "no-op when already fresh",
  );
  assert.equal(gqlRefreshCall(call, { op: "Other", queryId: "zzzzzzzz9999" }), undefined);

  const byPath = gqlRefreshCall(
    { url: `https://x.test/graphql/oldid12345/GetFeed`, method: "GET" },
    { op: "GetFeed", queryId: "qk7F9x2LmZ4p" },
  );
  assert.equal(byPath.url, "https://x.test/graphql/qk7F9x2LmZ4p/GetFeed");
  const byParam = gqlRefreshCall(
    {
      url: `https://x.test/graphql?operationName=GetViewer&extensions=${encodeURIComponent(JSON.stringify({ persistedQuery: { sha256Hash: OLD_HASH } }))}`,
    },
    { op: "GetViewer", hash: NEW_HASH },
  );
  assert.ok(
    byParam.url.includes(
      encodeURIComponent(JSON.stringify({ persistedQuery: { sha256Hash: NEW_HASH } })),
    ),
  );
  const airbnb = gqlRefreshCall(
    { url: `https://x.test/api/v3/GetViewer/${OLD_HASH}` },
    { op: "GetViewer", hash: NEW_HASH },
  );
  assert.equal(airbnb.url, `https://x.test/api/v3/GetViewer/${NEW_HASH}`);
});

function sandbox(sources) {
  const logs = [];
  const context = vm.createContext({
    console: { log: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)) },
    setTimeout,
    URL,
    __helpTopics: {},
    __lastTarget: undefined,
    __key: (target) => JSON.stringify(target),
  });
  for (const source of sources) vm.runInContext(source, context);
  return { context, logs };
}

function fakeBase(overrides = {}) {
  const state = {
    controls: [
      { role: "button", name: "Save" },
      { role: "link", name: "Home" },
    ],
    lists: 0,
  };
  const storesReader = async () => ({
    stores: [{ kind: "next", summary: { keys: ["props", "buildId"] }, data: { token: "SECRET" } }],
    kinds: ["next"],
  });
  const base = {
    glance: async () => ({
      url: "https://x.test/app?token=SECRET",
      title: "App",
      controls: state.controls,
    }),
    inspect: async () => ({ fiber: true, next: true, apolloGlobal: false }),
    network: {
      list: async (options) => {
        state.lists += 1;
        if (options && options.type === "Script") return [];
        return [
          { id: "1", method: "GET", url: "https://x.test/api/items?token=SECRET", type: "Fetch" },
          { id: "2", method: "POST", url: "https://x.test/graphql", type: "Fetch" },
        ];
      },
      body: async (id) =>
        id === "1"
          ? { text: JSON.stringify({ items: [], total: 2 }) }
          : { text: JSON.stringify({ data: { viewer: { id: 1 } } }) },
      graphql: async () => [{ op: "GetViewer" }],
    },
    state: Object.assign(async () => ({}), { stores: storesReader }),
    tokens: async () => ({
      csrf: [{ source: "meta", name: "csrf-token", value: "SECRETVALUE" }],
      headers: { "x-csrf-token": "SECRETVALUE2", authorization: "Bearer SECRET3" },
      persistedQueries: [],
    }),
    cdp: async () => ({}),
    code: { bundle: async () => ({}) },
    ...overrides,
  };
  return { base, state };
}

test("sandbox page.atlas() and page.diff() over a fake page, names only", async () => {
  const { context } = sandbox([browserAtlasApi]);
  const { base, state } = fakeBase();
  const page = context.__extendPageAtlas({ tabId: 9 }, base);
  const atlas = await page.atlas();
  const json = JSON.stringify(atlas);
  assert.ok(Buffer.byteLength(json) <= ATLAS_MAX_BYTES);
  assert.ok(!json.includes("SECRET"), "no token, header value or store data in the atlas");
  assert.equal(atlas.url, "https://x.test/app");
  assert.deepEqual(plain(atlas.controls), [
    { r: "button", n: "Save" },
    { r: "link", n: "Home" },
  ]);
  assert.deepEqual(plain(atlas.endpoints), [
    { m: "GET", p: "/api/items", k: ["items", "total"] },
    { m: "POST", p: "/graphql", k: ["viewer"] },
  ]);
  assert.deepEqual(plain(atlas.stores), [{ kind: "next", keys: ["props", "buildId"] }]);
  assert.deepEqual(plain(atlas.headers), ["csrf-token", "x-csrf-token", "authorization"]);
  assert.deepEqual(plain(atlas.gql), ["GetViewer"]);
  assert.ok(atlas.fw.includes("react") && atlas.fw.includes("next"));

  const settled = await page.diff();
  assert.deepEqual(
    plain(settled),
    { added: [], removed: [], changed: [] },
    "atlas() set the baseline",
  );
  state.controls.push({ role: "button", name: "Delete" });
  const delta = await page.diff();
  assert.deepEqual(Object.keys(delta).sort(), ["added", "changed", "removed"]);
  assert.deepEqual(plain(delta), {
    added: [{ path: "controls[2]", value: { r: "button", n: "Delete" } }],
    removed: [],
    changed: [],
  });
  assert.equal(typeof page.code.graphql, "function");
});

test("atlasViewportOf bounds, dedupes and keys viewport items; atlasOf never carries them", () => {
  const items = atlasViewportOf([
    { tag: "H2", text: "  Hello\n   world  " },
    { key: "article:Hello world", text: "Hello world" },
    { tag: "h2", text: "Hello world" },
    { text: "" },
    "Bare string item",
    ...Array.from({ length: 60 }, (_, i) => ({ text: `Item ${i}` })),
  ]);
  assert.ok(items.length <= 40, "capped at ATLAS_MAX_VIEWPORT");
  assert.equal(items[0].text, "Hello world");
  assert.equal(items[0].key, "h2:Hello world");
  assert.deepEqual(atlasViewportOf(null), []);
  assert.deepEqual(atlasViewportOf({ items: [{ text: "one" }] }), [{ key: "one", text: "one" }]);
  // Viewport material is diff-baseline only: the budgeted atlas builder ignores it entirely.
  const atlas = atlasOf({ url: "https://x.test/app", viewport: items });
  assert.equal("viewport" in atlas, false);
  assert.ok(Buffer.byteLength(JSON.stringify(atlas)) <= ATLAS_MAX_BYTES);
});

test("atlasViewportOf collapses nested ancestors with identical text into one entry", () => {
  const items = atlasViewportOf([
    { tag: "article", text: "Ada on compilers" },
    { tag: "div", text: "Ada on compilers" },
    { tag: "li", text: "Ada on compilers" },
    { key: "li:Grace on navies", tag: "li", text: "Grace on navies" },
    { tag: "article", text: "Grace on navies" },
    { tag: "h2", text: "Heading" },
  ]);
  assert.deepEqual(items, [
    { key: "article:Ada on compilers", text: "Ada on compilers" },
    { key: "li:Grace on navies", text: "Grace on navies" },
    { key: "h2:Heading", text: "Heading" },
  ]);
});

test("atlasScriptResourcesOf flattens cross-origin scripts from a CDP resource tree, bounded", () => {
  const tree = {
    frameTree: {
      frame: { id: "F1", url: "https://x.com/home" },
      resources: [
        { url: "https://abs.twimg.com/chunk-main.js", type: "Script" },
        { url: "https://x.com/style.css", type: "Stylesheet" },
        { url: "https://static.licdn.com/track.js?v=2", type: "Script" },
      ],
      childFrames: [
        {
          frame: { id: "F2", url: "https://x.com/embed" },
          resources: [
            { url: "https://abs.twimg.com/chunk-main.js", type: "Script" },
            { url: "https://cdn.example.test/lazy.mjs", type: "Other" },
            { url: "https://cdn.example.test/data.json", type: "Other" },
          ],
        },
      ],
    },
  };
  assert.deepEqual(atlasScriptResourcesOf(tree), [
    { frameId: "F1", url: "https://abs.twimg.com/chunk-main.js" },
    { frameId: "F1", url: "https://static.licdn.com/track.js?v=2" },
    { frameId: "F2", url: "https://cdn.example.test/lazy.mjs" },
  ]);
  assert.equal(atlasScriptResourcesOf(tree, 2).length, 2);
  assert.deepEqual(atlasScriptResourcesOf(null), []);
  assert.deepEqual(atlasScriptResourcesOf(undefined), []);
});

test("sandbox page.diff() reports viewport main-content changes after scrolling", async () => {
  const { context } = sandbox([browserAtlasApi]);
  const state = {
    viewport: [
      { key: "article:Tweet from Ada", tag: "article", text: "Tweet from Ada about compilers" },
      { key: "h2:Hello world", tag: "h2", text: "Hello world" },
    ],
  };
  const { base } = fakeBase({
    inspect: async (fn) =>
      fn && fn.name === "__atlasViewportScan"
        ? { items: state.viewport }
        : { fiber: false, next: false, apolloGlobal: false },
  });
  const page = context.__extendPageAtlas({ tabId: 9 }, base);
  const atlas = await page.atlas();
  assert.equal("viewport" in atlas, false, "viewport items never enter the budgeted atlas");
  assert.ok(Buffer.byteLength(JSON.stringify(atlas)) <= ATLAS_MAX_BYTES);
  assert.deepEqual(plain(await page.diff()), { added: [], removed: [], changed: [] });
  // Scrolled 1,200px: Ada's tweet left the viewport, Grace's entered. Header controls unchanged.
  state.viewport = [
    { key: "h2:Hello world", tag: "h2", text: "Hello world" },
    { key: "article:Tweet from Grace", tag: "article", text: "Tweet from Grace about navies" },
  ];
  const delta = await page.diff();
  assert.deepEqual(plain(delta.added), [
    {
      path: "viewport[article:Tweet from Grace]",
      value: { key: "article:Tweet from Grace", text: "Tweet from Grace about navies" },
    },
  ]);
  assert.deepEqual(plain(delta.removed), [
    {
      path: "viewport[article:Tweet from Ada]",
      value: { key: "article:Tweet from Ada", text: "Tweet from Ada about compilers" },
    },
  ]);
  assert.deepEqual(plain(delta.changed), []);
});

test("sandbox page.code.graphql() harvests cross-origin chunks via CDP resources", async () => {
  const { context } = sandbox([browserAtlasApi]);
  const cdpCalls = [];
  const { base } = fakeBase({
    // The live bug: network recording has no Script rows for cross-origin webpack bundles.
    network: {
      list: async () => [],
      body: async () => null,
      graphql: async () => [],
    },
    cdp: async (method, params) => {
      cdpCalls.push({ method, params });
      if (method === "Page.getResourceTree")
        return {
          frameTree: {
            frame: { id: "F1", url: "https://x.com/home" },
            resources: [
              { url: "https://abs.twimg.com/chunk-main.js", type: "Script" },
              { url: "https://static.licdn.com/track.js", type: "Script" },
              { url: "https://x.com/app.css", type: "Stylesheet" },
            ],
          },
        };
      if (method === "Page.getResourceContent")
        return params.url.includes("twimg")
          ? { content: chunkFixture, base64Encoded: false }
          : {
              content: "const t={operationName:'Untracked',queryId:'nope'};",
              base64Encoded: false,
            };
      return {};
    },
  });
  const page = context.__extendPageAtlas({ tabId: 9 }, base);
  const result = await page.code.graphql();
  assert.equal(result.sources, 2, "both cross-origin scripts were read via CDP");
  const byOp = new Map(plain(result.harvested).map((entry) => [entry.op, entry]));
  assert.equal(byOp.get("GetViewer")?.hash, NEW_HASH);
  assert.deepEqual(byOp.get("GetFeed"), { op: "GetFeed", queryId: "qk7F9x2LmZ4p" });
  assert.ok(
    cdpCalls.some(
      (call) =>
        call.method === "Page.getResourceContent" &&
        call.params.frameId === "F1" &&
        call.params.url === "https://abs.twimg.com/chunk-main.js",
    ),
    "content read with the frame id from the resource tree",
  );
  assert.ok(
    !cdpCalls.some((call) => String(call.params?.url ?? "").includes("app.css")),
    "non-script resources are never read",
  );
});

test("page.graphql.call retries once with a harvested hash, never on a wall", async () => {
  async function run(replayAnswers) {
    const { context } = sandbox([browserPosthocNetApi, browserAtlasApi]);
    const sent = [];
    const entry = {
      id: "g1",
      method: "POST",
      url: "https://x.test/graphql",
      status: 200,
      requestBody: JSON.stringify({
        operationName: "GetViewer",
        query: "query GetViewer { viewer { id } }",
        variables: {},
        extensions: { persistedQuery: { version: 1, sha256Hash: OLD_HASH } },
      }),
    };
    const chunk = {
      id: "s1",
      method: "GET",
      url: "https://x.test/chunk.js",
      type: "Script",
      status: 200,
    };
    const base = {
      __pnTarget: { tabId: 3 },
      network: {
        list: async () => [entry, chunk],
        body: async (id) => {
          if (id === "s1") return { text: chunkFixture };
          return { data: { viewer: { id: 1 } } };
        },
        get: async (id) => (id === "g1" ? entry : undefined),
      },
      replay: async (id, changes) => {
        sent.push(changes);
        return replayAnswers[sent.length - 1] ?? replayAnswers[replayAnswers.length - 1];
      },
      inspect: async () => ({}),
      summary: async () => ({}),
      feed: { collect: async () => ({ items: [] }) },
    };
    // __pnEntries reads through __call when the page carries __pnTarget; keep the sandbox on
    // the direct path by leaving __call undefined there (the realm has no __call in this vm).
    const page = context.__extendPagePosthocNet({ tabId: 3 }, base);
    const extended = context.__extendPageAtlas({ tabId: 3 }, page);
    return { extended, sent };
  }

  const healed = await run([
    { status: 404, json: { errors: [{ message: "PersistedQueryNotFound" }] } },
    { status: 200, json: { data: { viewer: { id: 2 } } } },
  ]);
  const call = healed.extended.graphql.call.bind(healed.extended.graphql);
  const data = await call("GetViewer", {});
  assert.deepEqual(data, { viewer: { id: 2 } }, "the refreshed retry answered");
  assert.equal(healed.sent.length, 2, "exactly one retry");
  assert.equal(healed.sent[0].json.extensions.persistedQuery.sha256Hash, OLD_HASH);
  assert.equal(healed.sent[1].json.extensions.persistedQuery.sha256Hash, NEW_HASH);

  const walled = await run([{ status: 403, json: { errors: [{ message: "denied" }] } }]);
  const denied = await walled.extended.graphql.call("GetViewer", {});
  assert.equal(walled.sent.length, 1, "a 403 never retries");
  assert.deepEqual(plain(denied), { errors: [{ message: "denied" }] });
});

test("site.diff(op, params) returns only the delta between mapped calls in one session", async () => {
  const { context } = sandbox([browserSitesApi, browserAtlasApi]);
  const answers = [
    { items: [1, 2], total: 2 },
    { items: [1, 3], total: 2, fresh: true },
  ];
  const calls = [];
  context.__call = async (request) => {
    calls.push(request);
    return answers.shift();
  };
  context.__graftDefaultSite = "x.test";
  const first = await context.site.diff("list-items", { q: "a" });
  assert.deepEqual(Object.keys(first).sort(), ["added", "changed", "removed"]);
  assert.equal(first.added.length, 2, "the first call reports the top-level shape as added");
  const second = await context.site.diff("list-items", { q: "a" });
  assert.deepEqual(plain(second), {
    added: [{ path: "fresh", value: true }],
    removed: [],
    changed: [{ path: "items[1]", from: 2, to: 3 }],
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].site, "x.test");
  // A bound site carries its host without a tab or a default.
  const bound = context.site("y.test");
  answers.push({ ok: 1 });
  await bound.diff("ping", {});
  assert.equal(calls[calls.length - 1].site, "y.test");
});
