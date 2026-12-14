// The dynamic patches api over real loopback HTTP: site-call allowlist refusals, Fetch
// Metadata gates, watchers passthrough, and the static mount staying static. Deps are fakes
// shaped like the site-mapper ops and the routine store; headers go through node:http because
// fetch cannot be trusted to keep Sec-Fetch-Site.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PATCH_SITE_CALL_PATH,
  PATCH_WATCHERS_PATH,
  hasExplicitRead,
  patchOperationRefusal,
} from "../dist/patches-api.js";
import { startPatchesServer } from "../dist/patches-server.js";

const OPS = [
  { id: "list-items", kind: "http", source: "api", method: "GET", path: "/api/items" },
  { id: "search", kind: "http", source: "ability", effect: "read" },
  { id: "create-item", kind: "http", source: "api", method: "POST", path: "/api/items" },
  { id: "delete-item", kind: "http", source: "api", method: "DELETE", path: "/api/items/1" },
  { id: "pay-now", kind: "http", source: "api", method: "POST", path: "/api/pay" },
  { id: "mystery", kind: "http", source: "api", method: "POST", path: "/api/mystery" },
  { id: "scripty", kind: "script", source: "helper" },
];

test("allowlist classifier: explicit read only, everything else refused", () => {
  const byId = Object.fromEntries(OPS.map((op) => [op.id, op]));
  assert.equal(patchOperationRefusal(byId["list-items"]), undefined);
  assert.equal(patchOperationRefusal(byId["search"]), undefined);
  assert.equal(patchOperationRefusal(byId["create-item"]).status, 403);
  assert.equal(patchOperationRefusal(byId["delete-item"]).status, 403);
  assert.equal(patchOperationRefusal(byId["pay-now"]).status, 403);
  // POST http op with no recorded effect: classified by method as write, and in any case not
  // explicitly read, so refused twice over.
  assert.equal(patchOperationRefusal(byId["mystery"]).status, 403);
  assert.equal(patchOperationRefusal(byId["scripty"]).status, 403);
  assert.equal(patchOperationRefusal(undefined).status, 404);
  assert.equal(hasExplicitRead(byId["list-items"]), true);
  assert.equal(hasExplicitRead(byId["mystery"]), false);
});

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "patches-api-"));
  const slugDir = join(dataDirectory, "patches", "live-page");
  await mkdir(slugDir, { recursive: true });
  await writeFile(join(slugDir, "index.html"), "<h1>live fixture</h1>\n");
  const calls = [];
  const watcherQueries = [];
  const server = await startPatchesServer({
    dataDirectory,
    api: {
      readOps: async () => OPS,
      callSite: async (site, operation, params) => {
        calls.push({ site, operation, params });
        return { rows: [1, 2, 3] };
      },
      watchers: (query) => {
        watcherQueries.push(query);
        return [
          {
            routineId: "r1",
            title: "Price watch",
            enabled: true,
            nextDueAt: null,
            updatedAt: "2026-12-14T00:00:00.000Z",
            latest: { price: 42 },
            history: [{ field: "price", valueNum: 42 }],
          },
        ];
      },
    },
  });
  return {
    server,
    calls,
    watcherQueries,
    async cleanup() {
      await server.close();
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
}

function http(port, { method = "GET", path, headers = {}, body } = {}) {
  return new Promise((resolveReq, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolveReq({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const sameOrigin = { "sec-fetch-site": "same-origin", "content-type": "application/json" };

test("site-call: same-origin explicit read runs and returns data plus provenance", async () => {
  const f = await fixture();
  try {
    const res = await http(f.server.port, {
      method: "POST",
      path: PATCH_SITE_CALL_PATH,
      headers: sameOrigin,
      body: JSON.stringify({ site: "example.com", operation: "list-items", params: { q: "x" } }),
    });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.text);
    assert.deepEqual(parsed.data, { rows: [1, 2, 3] });
    assert.equal(parsed.provenance.site, "example.com");
    assert.equal(parsed.provenance.operation, "list-items");
    assert.equal(parsed.provenance.effect, "read");
    assert.equal(typeof parsed.provenance.latencyMs, "number");
    assert.equal(res.headers["access-control-allow-origin"], undefined);
    assert.deepEqual(f.calls, [
      { site: "example.com", operation: "list-items", params: { q: "x" } },
    ]);
  } finally {
    await f.cleanup();
  }
});

test("site-call: cross-site, missing metadata, and non-POST are refused before any run", async () => {
  const f = await fixture();
  try {
    const body = JSON.stringify({ site: "example.com", operation: "list-items", params: {} });
    for (const headers of [
      { ...sameOrigin, "sec-fetch-site": "cross-site" },
      { ...sameOrigin, "sec-fetch-site": "same-site" },
      { "content-type": "application/json" },
    ]) {
      const res = await http(f.server.port, {
        method: "POST",
        path: PATCH_SITE_CALL_PATH,
        headers,
        body,
      });
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    const get = await http(f.server.port, {
      method: "GET",
      path: PATCH_SITE_CALL_PATH,
      headers: sameOrigin,
    });
    assert.equal(get.status, 405);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("site-call: write, irreversible, unclassified, script and unknown ops never run", async () => {
  const f = await fixture();
  try {
    const expected = {
      "create-item": 403,
      "delete-item": 403,
      "pay-now": 403,
      mystery: 403,
      scripty: 403,
      "no-such-op": 404,
    };
    for (const [operation, status] of Object.entries(expected)) {
      const res = await http(f.server.port, {
        method: "POST",
        path: PATCH_SITE_CALL_PATH,
        headers: sameOrigin,
        body: JSON.stringify({ site: "example.com", operation, params: {} }),
      });
      assert.equal(res.status, status, operation);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("watchers: loopback GET passes query through; foreign metadata and writes refused", async () => {
  const f = await fixture();
  try {
    const res = await http(f.server.port, {
      path: `${PATCH_WATCHERS_PATH}?routineId=r1&lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).watchers[0].latest.price, 42);
    assert.deepEqual(f.watcherQueries, [{ routineId: "r1", lastN: 5 }]);
    // No Fetch Metadata (a local non-browser client): allowed behind the loopback guard.
    const bare = await http(f.server.port, { path: PATCH_WATCHERS_PATH });
    assert.equal(bare.status, 200);
    const foreign = await http(f.server.port, {
      path: PATCH_WATCHERS_PATH,
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(foreign.status, 403);
    const post = await http(f.server.port, { method: "POST", path: PATCH_WATCHERS_PATH });
    assert.equal(post.status, 405);
  } finally {
    await f.cleanup();
  }
});

test("api paths keep the loopback host guard, and the static mount is unchanged", async () => {
  const f = await fixture();
  try {
    const badHost = await http(f.server.port, {
      path: PATCH_WATCHERS_PATH,
      headers: { host: `example.com:${f.server.port}` },
    });
    assert.equal(badHost.status, 403);
    const home = await http(f.server.port, { path: "/patches/live-page/" });
    assert.equal(home.status, 200);
    assert.match(home.text, /live fixture/);
    const post = await http(f.server.port, { method: "POST", path: "/patches/live-page/" });
    assert.equal(post.status, 405);
  } finally {
    await f.cleanup();
  }
});
