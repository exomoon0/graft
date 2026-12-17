/* global Response */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BundleDiffRadar,
  captureBundleSnapshot,
  diffBundleSnapshots,
  extractApiRoutes,
  extractAssetManifest,
  extractFlags,
  extractGraphqlOperations,
} from "../dist/index.js";
function tempDir() {
  return mkdtempSync(join(tmpdir(), "graft-utils-radar-"));
}
test("asset manifest resolves scripts, styles, and preloads against the page", () => {
  const html = `<html><head>
    <link rel="stylesheet" href="/static/app.css">
    <link rel="modulepreload" href="https://cdn.example.test/chunk-1.js">
    <link rel="icon" href="/favicon.ico">
    <script src="/static/main.js"></script>
    <script src="/static/main.js"></script>
    <script>import("/static/lazy.js")</script>
  </head></html>`;
  const manifest = extractAssetManifest(html, "https://app.example.test/home");
  assert.deepEqual(manifest.scripts, ["https://app.example.test/static/main.js"]);
  assert.deepEqual(manifest.styles, ["https://app.example.test/static/app.css"]);
  assert.deepEqual(manifest.preloads, [
    "https://app.example.test/static/lazy.js",
    "https://cdn.example.test/chunk-1.js",
  ]);
  assert.deepEqual(manifest.other, ["https://app.example.test/favicon.ico"]);
});
test("API routes and GraphQL operations come from quoted frontend strings", () => {
  const source = `
    const a = "/api/items";
    const b = "https://api.example.test/v2/users?page=1";
    const c = "/static/app.js";
    const d = "/api/v1/orders/123";
    const e = "/graphql";
    const f = "/v1/health";
    query Items { items { id } }
    mutation CreateOrder($input: OrderInput) { createOrder(input: $input) { id } }
    subscription OnOrder { orderUpdated { id } }
    client.query({ operationName: "GetProfile" });
  `;
  assert.deepEqual(extractApiRoutes(source), [
    "/api/items",
    "/api/v1/orders/123",
    "/graphql",
    "/v1/health",
    "/v2/users",
  ]);
  assert.deepEqual(extractGraphqlOperations(source), [
    "CreateOrder",
    "GetProfile",
    "Items",
    "OnOrder",
  ]);
});
test("flag extraction covers constants, named toggles, and data attributes", () => {
  const flags = extractFlags(`
    window.__FEATURE_NEW_DASHBOARD__ = true;
    const config = { featureFlag: "bulk_export", experiment: "checkout_v2" };
    <div data-feature="beta_banner"></div>
    const ignored = { feature: true, flag: false };
  `);
  assert.deepEqual(flags, ["beta_banner", "bulk_export", "checkout_v2", "new_dashboard"]);
});
test("bundle diffs report new routes, operations, flags, and changed assets", () => {
  const before = {
    version: 1,
    url: "https://app.test/",
    day: "2026-12-06",
    capturedAt: "2026-12-06T10:00:00.000Z",
    htmlHash: "html-a",
    assets: {
      scripts: ["https://app.test/app.js"],
      styles: [],
      preloads: [],
      other: [],
    },
    assetHashes: { "https://app.test/app.js": "hash-a" },
    apiRoutes: ["/api/v1/items"],
    graphqlOperations: ["Items"],
    flags: ["alpha"],
  };
  const after = {
    ...before,
    day: "2026-12-07",
    capturedAt: "2026-12-07T10:00:00.000Z",
    htmlHash: "html-b",
    assets: {
      scripts: ["https://app.test/app.js", "https://app.test/orders.js"],
      styles: [],
      preloads: [],
      other: [],
    },
    assetHashes: {
      "https://app.test/app.js": "hash-b",
      "https://app.test/orders.js": "hash-c",
    },
    apiRoutes: ["/api/v1/items", "/api/v2/orders"],
    graphqlOperations: ["Items", "CreateOrder"],
    flags: ["alpha", "beta"],
  };
  const diff = diffBundleSnapshots(before, after);
  assert.deepEqual(diff.addedAssets, ["https://app.test/orders.js"]);
  assert.deepEqual(diff.removedAssets, []);
  assert.deepEqual(diff.changedAssets, ["https://app.test/app.js"]);
  assert.deepEqual(diff.addedApiRoutes, ["/api/v2/orders"]);
  assert.deepEqual(diff.addedGraphqlOperations, ["CreateOrder"]);
  assert.deepEqual(diff.addedFlags, ["beta"]);
  assert.equal(diff.htmlChanged, true);
  assert.equal(diff.from, "2026-12-06");
  assert.equal(diff.to, "2026-12-07");
  const firstRun = diffBundleSnapshots(null, after);
  assert.equal(firstRun.from, null);
  assert.deepEqual(firstRun.addedApiRoutes, ["/api/v1/items", "/api/v2/orders"]);
});
test("radar stores day-over-day snapshots and reports newly shipped routes and flags", async () => {
  const directory = tempDir();
  try {
    let clock = Date.parse("2026-12-06T10:00:00.000Z");
    let phase = 1;
    const fetchImpl = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://app.test/") {
        return new Response(
          '<html><head><script src="/app.js"></script></head><body>app</body></html>',
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url === "https://app.test/app.js") {
        const source =
          phase === 1
            ? 'fetch("/api/v1/items"); query Items { items { id } } window.__FEATURE_ALPHA__=true;'
            : 'fetch("/api/v1/items"); fetch("/api/v2/orders"); query Items { items { id } } mutation CreateOrder { createOrder { id } } window.__FEATURE_ALPHA__=true; window.__FEATURE_BETA__=true;';
        return new Response(source, {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const radar = new BundleDiffRadar({
      root: directory,
      fetchImpl,
      now: () => clock,
    });
    const first = await radar.capture({ url: "https://app.test/" });
    assert.equal(first.baselineDay, null);
    assert.equal(first.diff.from, null);
    assert.deepEqual(first.snapshot.apiRoutes, ["/api/v1/items"]);
    assert.deepEqual(first.snapshot.graphqlOperations, ["Items"]);
    assert.deepEqual(first.snapshot.flags, ["alpha"]);
    assert.equal(existsSync(first.path), true);
    clock = Date.parse("2026-12-07T10:00:00.000Z");
    phase = 2;
    const second = await radar.capture({ url: "https://app.test/" });
    assert.equal(second.baselineDay, "2026-12-06");
    assert.deepEqual(second.diff.addedApiRoutes, ["/api/v2/orders"]);
    assert.deepEqual(second.diff.addedGraphqlOperations, ["CreateOrder"]);
    assert.deepEqual(second.diff.addedFlags, ["beta"]);
    assert.deepEqual(second.diff.changedAssets, ["https://app.test/app.js"]);
    assert.equal(second.diff.htmlChanged, false);
    const history = radar.history("https://app.test/");
    assert.deepEqual(
      history.map((snapshot) => snapshot.day),
      ["2026-12-06", "2026-12-07"],
    );
    assert.equal(second.path, join(directory, "snapshots", "app.test", "2026-12-07.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
test("bundle capture reads a live loopback page and its script assets", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/app.js") {
      response.writeHead(200, { "content-type": "application/javascript" });
      response.end(
        'fetch("/api/v1/live"); query Live { live { id } } window.__FEATURE_LIVE_BUNDLE__=true;',
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<html><head><script src="/app.js"></script></head><body>app</body></html>');
  });
  const port = await listen(server);
  try {
    const snapshot = await captureBundleSnapshot({
      url: `http://127.0.0.1:${port}/`,
    });
    assert.deepEqual(snapshot.assets.scripts, [`http://127.0.0.1:${port}/app.js`]);
    assert.deepEqual(snapshot.apiRoutes, ["/api/v1/live"]);
    assert.deepEqual(snapshot.graphqlOperations, ["Live"]);
    assert.deepEqual(snapshot.flags, ["live_bundle"]);
    assert.equal(snapshot.assetHashes[`http://127.0.0.1:${port}/app.js`]?.length, 64);
  } finally {
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
});
