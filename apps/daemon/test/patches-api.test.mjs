// The dynamic patches api over real loopback HTTP: site-call allowlist refusals, Fetch
// Metadata gates, watchers passthrough, and the static mount staying static. Deps are fakes
// shaped like the site-mapper ops and the routine store; headers go through node:http because
// fetch cannot be trusted to keep Sec-Fetch-Site.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import {
  PATCH_SITE_CALL_PATH,
  PATCH_WATCHERS_PATH,
  hasExplicitRead,
  patchOperationRefusal,
} from "../dist/patches-api.js";
import { startPatchesServer } from "../dist/patches-server.js";
import { createRoutineScopeChat } from "../dist/routine-tool.js";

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
    // Missing or non-same-origin Fetch Metadata is refused (fail closed).
    for (const headers of [
      {},
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
    ]) {
      const refused = await http(f.server.port, { path: PATCH_WATCHERS_PATH, headers });
      assert.equal(refused.status, 403, JSON.stringify(headers));
    }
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

function seedRoutine(
  store,
  dataDirectory,
  { title, origin, ownerPrincipal, browserId, price, deletedAt = null },
) {
  const chat = createRoutineScopeChat(store, dataDirectory, title, origin);
  const now = new Date().toISOString();
  const routine = store.createRoutine({
    routineId: randomUUID(),
    ownerPrincipal,
    chatId: chat.chatId,
    title,
    instruction: `Watch ${title}.`,
    check: "return true",
    checkShell: null,
    sites: ["example.com"],
    listen: null,
    schedule: { kind: "interval", everyMinutes: 5, anchorUtc: now, timeZone: "UTC" },
    nextDueAt: now,
    requiredBrowserInstanceId: browserId ?? null,
    webhook: null,
    webhookOnly: false,
    effect: "read",
    enabled: true,
    deletedAt: null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  store.watcherHistory.recordCheck(
    routine.routineId,
    { met: true, value: { price, note: `${title}-secret` } },
    { ts: Date.parse("2026-12-14T00:00:00.000Z"), site: "example.com", watcherName: title },
  );
  if (deletedAt) {
    store.deleteRoutine(routine.routineId, routine.revision, deletedAt);
  }
  return routine;
}

async function scopedFixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "patches-watchers-scope-"));
  const store = openChatStore(dataDirectory);
  const cliOwned = seedRoutine(store, dataDirectory, {
    title: "CLI Watch",
    origin: "cli",
    ownerPrincipal: "cli:local",
    price: 10,
  });
  const cliLegacy = seedRoutine(store, dataDirectory, {
    title: "CLI Legacy Watch",
    origin: "cli",
    ownerPrincipal: undefined,
    price: 11,
  });
  const aliceA = seedRoutine(store, dataDirectory, {
    title: "Alice Profile A",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: "profile-a",
    price: 20,
  });
  const aliceB = seedRoutine(store, dataDirectory, {
    title: "Alice Profile B",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: "profile-b",
    price: 21,
  });
  const aliceUnpinned = seedRoutine(store, dataDirectory, {
    title: "Alice Unpinned",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: null,
    price: 22,
  });
  const bob = seedRoutine(store, dataDirectory, {
    title: "Bob Watch",
    origin: "mcp",
    ownerPrincipal: "mcp:bob",
    browserId: "profile-b",
    price: 30,
  });
  const aliceDeleted = seedRoutine(store, dataDirectory, {
    title: "Alice Deleted",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: "profile-a",
    price: 29,
    deletedAt: "2026-12-14T01:00:00.000Z",
  });
  store.close();
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return {
    dataDirectory,
    cliOwned,
    cliLegacy,
    aliceA,
    aliceB,
    aliceUnpinned,
    bob,
    aliceDeleted,
  };
}

test("watchers: unbound and blank-owner servers fail closed even on same-origin GET", async (t) => {
  const f = await scopedFixture(t);
  for (const watcherOwner of [undefined, { principal: "" }, { principal: "   " }]) {
    const server = await startPatchesServer({ dataDirectory: f.dataDirectory, watcherOwner });
    try {
      for (const path of [
        PATCH_WATCHERS_PATH,
        `${PATCH_WATCHERS_PATH}?routineId=${f.bob.routineId}&lastN=5`,
        `${PATCH_WATCHERS_PATH}?routineId=${f.cliOwned.routineId}&lastN=5`,
      ]) {
        const res = await http(server.port, {
          path,
          headers: { "sec-fetch-site": "same-origin" },
        });
        assert.equal(res.status, 403, `${JSON.stringify(watcherOwner)} ${path}`);
        assert.doesNotMatch(res.text, /secret|Bob Watch|CLI Watch|Alice/);
      }
    } finally {
      await server.close();
    }
  }
});

test("watchers: single-owner cli:local Patch page reads only its own watchers and history", async (t) => {
  const f = await scopedFixture(t);
  const server = await startPatchesServer({
    dataDirectory: f.dataDirectory,
    watcherOwner: { principal: "cli:local", legacyOrigin: "cli" },
  });
  try {
    const listRes = await http(server.port, {
      path: `${PATCH_WATCHERS_PATH}?lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.text).watchers;
    assert.deepEqual(
      list.map((w) => w.routineId).sort(),
      [f.cliOwned.routineId, f.cliLegacy.routineId].sort(),
    );
    assert.equal(list.find((w) => w.routineId === f.cliOwned.routineId).latest.price, 10);
    assert.doesNotMatch(listRes.text, /Alice|Bob/);

    // Explicit ?routineId= for own routine succeeds with history.
    const ownProbe = await http(server.port, {
      path: `${PATCH_WATCHERS_PATH}?routineId=${f.cliOwned.routineId}&lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(ownProbe.status, 200);
    const ownRows = JSON.parse(ownProbe.text).watchers;
    assert.equal(ownRows.length, 1);
    assert.equal(ownRows[0].routineId, f.cliOwned.routineId);
    assert.equal(ownRows[0].latest.price, 10);

    // Explicit ?routineId= for foreign owner returns empty list without leaking existence/history.
    const bobProbe = await http(server.port, {
      path: `${PATCH_WATCHERS_PATH}?routineId=${f.bob.routineId}&lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(bobProbe.status, 200);
    assert.deepEqual(JSON.parse(bobProbe.text), { watchers: [] });

    // Missing Sec-Fetch-Site is refused even when the server is owner-bound.
    const bare = await http(server.port, { path: `${PATCH_WATCHERS_PATH}?lastN=5` });
    assert.equal(bare.status, 403);
  } finally {
    await server.close();
  }
});

test("watchers: multi-principal and cross-profile isolation blocks listing and routineId probes", async (t) => {
  const f = await scopedFixture(t);
  const aliceServer = await startPatchesServer({
    dataDirectory: f.dataDirectory,
    watcherOwner: { principal: "mcp:alice", browserId: "profile-a" },
  });
  const bobServer = await startPatchesServer({
    dataDirectory: f.dataDirectory,
    watcherOwner: { principal: "mcp:bob", browserId: "profile-b" },
  });
  try {
    // Alice (profile-a) only sees aliceA — not aliceB, aliceUnpinned, aliceDeleted, bob, or cli.
    const aliceList = await http(aliceServer.port, {
      path: `${PATCH_WATCHERS_PATH}?lastN=5&ownerPrincipal=mcp:bob&browserId=profile-b`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(aliceList.status, 200);
    assert.deepEqual(
      JSON.parse(aliceList.text).watchers.map((w) => w.routineId),
      [f.aliceA.routineId],
    );
    assert.doesNotMatch(aliceList.text, /Bob|CLI|Profile B|Unpinned|Deleted/);

    // Explicit routineId probes from Alice to other principals, profiles, unpinned, or deleted return [].
    for (const forbidden of [
      f.aliceB,
      f.aliceUnpinned,
      f.aliceDeleted,
      f.bob,
      f.cliOwned,
      f.cliLegacy,
    ]) {
      const probe = await http(aliceServer.port, {
        path: `${PATCH_WATCHERS_PATH}?routineId=${forbidden.routineId}&lastN=5`,
        headers: { "sec-fetch-site": "same-origin" },
      });
      assert.equal(probe.status, 200, forbidden.title);
      assert.deepEqual(JSON.parse(probe.text), { watchers: [] }, forbidden.title);
    }

    // Bob (profile-b) only sees bob — not aliceA, aliceB, or cli.
    const bobList = await http(bobServer.port, {
      path: `${PATCH_WATCHERS_PATH}?lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(bobList.status, 200);
    assert.deepEqual(
      JSON.parse(bobList.text).watchers.map((w) => w.routineId),
      [f.bob.routineId],
    );
    const bobProbingAlice = await http(bobServer.port, {
      path: `${PATCH_WATCHERS_PATH}?routineId=${f.aliceB.routineId}&lastN=5`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(bobProbingAlice.status, 200);
    assert.deepEqual(JSON.parse(bobProbingAlice.text), { watchers: [] });
  } finally {
    await aliceServer.close();
    await bobServer.close();
  }
});
