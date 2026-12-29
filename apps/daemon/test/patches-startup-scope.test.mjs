// Real daemon startup-path regression tests for /patches/api/watchers owner/profile binding:
// exercises startCoreTransport(...) directly rather than injecting a fake patches API or scope.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { startCoreTransport } from "../dist/core-transport.js";
import { PATCH_WATCHERS_PATH } from "../dist/patches-api.js";
import { startPatchesServer } from "../dist/patches-server.js";
import { createRoutineScopeChat } from "../dist/routine-tool.js";

function httpGet(urlString, headers = {}) {
  const url = new URL(urlString);
  return new Promise((resolveReq, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolveReq({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function seedRoutine(store, directory, { title, origin, ownerPrincipal, browserId, price }) {
  const chat = createRoutineScopeChat(store, directory, title, origin);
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
    { ts: Date.parse("2026-12-29T00:00:00.000Z"), site: "example.com", watcherName: title },
  );
  return routine;
}

async function seedDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "graft-patches-startup-"));
  const store = openChatStore(directory);
  const cliOwned = seedRoutine(store, directory, {
    title: "Local CLI Watch",
    origin: "cli",
    ownerPrincipal: "cli:local",
    price: 101,
  });
  const cliLegacy = seedRoutine(store, directory, {
    title: "Local CLI Legacy Watch",
    origin: "cli",
    ownerPrincipal: undefined,
    price: 102,
  });
  const mcpLocal = seedRoutine(store, directory, {
    title: "Local MCP Watch",
    origin: "mcp",
    ownerPrincipal: "mcp:local",
    price: 201,
  });
  const aliceA = seedRoutine(store, directory, {
    title: "Alice Profile A",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: "profile-a",
    price: 301,
  });
  const aliceB = seedRoutine(store, directory, {
    title: "Alice Profile B",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: "profile-b",
    price: 302,
  });
  const aliceUnpinned = seedRoutine(store, directory, {
    title: "Alice Unpinned",
    origin: "mcp",
    ownerPrincipal: "mcp:alice",
    browserId: null,
    price: 303,
  });
  const bob = seedRoutine(store, directory, {
    title: "Bob Foreign Watch",
    origin: "mcp",
    ownerPrincipal: "mcp:bob",
    browserId: "profile-b",
    price: 401,
  });
  const remoteDevice = seedRoutine(store, directory, {
    title: "Remote Device Watch",
    origin: "mcp",
    ownerPrincipal: "mcp:remote:device",
    price: 501,
  });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    store,
    cliOwned,
    cliLegacy,
    mcpLocal,
    aliceA,
    aliceB,
    aliceUnpinned,
    bob,
    remoteDevice,
  };
}

test("normal daemon startup binds patches mount to cli:local and denies foreign owners and unbound headers", async (t) => {
  const f = await seedDirectory(t);
  const browser = new BrowserControlService();
  const transport = await startCoreTransport(f.directory, {
    browserControl: browser,
    store: f.store,
  });
  try {
    assert.ok(transport.patchesUrl, "startCoreTransport must mount the patches server");
    const origin = new URL(transport.patchesUrl).origin;

    // Intended single-owner local caller gets non-empty authorized watcher history.
    const listRes = await httpGet(`${origin}${PATCH_WATCHERS_PATH}?lastN=5`, {
      "sec-fetch-site": "same-origin",
    });
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.text).watchers;
    assert.deepEqual(
      list.map((w) => w.routineId).sort(),
      [f.cliOwned.routineId, f.cliLegacy.routineId].sort(),
    );
    const owned = list.find((w) => w.routineId === f.cliOwned.routineId);
    assert.equal(owned.latest.price, 101);
    assert.equal(owned.history.length >= 1, true);
    assert.doesNotMatch(listRes.text, /Alice|Bob|Remote Device|Local MCP/);

    // Caller-asserted query parameters never expand or switch the server-bound owner.
    const spoofed = await httpGet(
      `${origin}${PATCH_WATCHERS_PATH}?lastN=5&ownerPrincipal=mcp:bob&browserId=profile-b`,
      { "sec-fetch-site": "same-origin" },
    );
    assert.equal(spoofed.status, 200);
    assert.deepEqual(
      JSON.parse(spoofed.text)
        .watchers.map((w) => w.routineId)
        .sort(),
      [f.cliOwned.routineId, f.cliLegacy.routineId].sort(),
    );

    // Foreign owners cannot be probed by explicit routineId.
    for (const forbidden of [f.mcpLocal, f.aliceA, f.aliceB, f.bob, f.remoteDevice]) {
      const probe = await httpGet(
        `${origin}${PATCH_WATCHERS_PATH}?routineId=${forbidden.routineId}&lastN=5`,
        { "sec-fetch-site": "same-origin" },
      );
      assert.equal(probe.status, 200, forbidden.title);
      assert.deepEqual(JSON.parse(probe.text), { watchers: [] }, forbidden.title);
    }

    // Unbound (missing/non-same-origin) Fetch Metadata requests fail closed with 403.
    for (const headers of [
      {},
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
    ]) {
      const refused = await httpGet(`${origin}${PATCH_WATCHERS_PATH}?lastN=5`, headers);
      assert.equal(refused.status, 403, JSON.stringify(headers));
      assert.doesNotMatch(refused.text, /secret|Local CLI|Alice|Bob/);
    }
  } finally {
    await transport.close();
  }
});

test("daemon startup with server-bound profile scope isolates unrelated profiles and foreign owners", async (t) => {
  const f = await seedDirectory(t);
  const browser = new BrowserControlService();
  const transport = await startCoreTransport(
    f.directory,
    { browserControl: browser, store: f.store },
    undefined,
    { watcherOwner: { principal: "mcp:alice", browserId: "profile-a" } },
  );
  try {
    assert.ok(transport.patchesUrl);
    const origin = new URL(transport.patchesUrl).origin;

    const listRes = await httpGet(`${origin}${PATCH_WATCHERS_PATH}?lastN=5`, {
      "sec-fetch-site": "same-origin",
    });
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.text).watchers;
    assert.deepEqual(
      list.map((w) => w.routineId),
      [f.aliceA.routineId],
    );
    assert.equal(list[0].latest.price, 301);
    assert.equal(list[0].history.length >= 1, true);
    assert.doesNotMatch(listRes.text, /Profile B|Unpinned|Bob|CLI|Remote Device/);

    for (const forbidden of [f.aliceB, f.aliceUnpinned, f.bob, f.cliOwned, f.remoteDevice]) {
      const probe = await httpGet(
        `${origin}${PATCH_WATCHERS_PATH}?routineId=${forbidden.routineId}&lastN=5`,
        { "sec-fetch-site": "same-origin" },
      );
      assert.equal(probe.status, 200, forbidden.title);
      assert.deepEqual(JSON.parse(probe.text), { watchers: [] }, forbidden.title);
    }
  } finally {
    await transport.close();
  }
});

test("blank-owner daemon startup and direct unbound patches server fail closed with 403", async (t) => {
  const f = await seedDirectory(t);
  const browser = new BrowserControlService();
  const transport = await startCoreTransport(
    f.directory,
    { browserControl: browser, store: f.store },
    undefined,
    { watcherOwner: { principal: "   " } },
  );
  const direct = await startPatchesServer({ dataDirectory: f.directory });
  try {
    const origins = [new URL(transport.patchesUrl).origin, direct.origin];
    for (const origin of origins) {
      const res = await httpGet(`${origin}${PATCH_WATCHERS_PATH}?lastN=5`, {
        "sec-fetch-site": "same-origin",
      });
      assert.equal(res.status, 403, origin);
      assert.doesNotMatch(res.text, /secret|Local CLI|Alice|Bob/);
    }
  } finally {
    await direct.close();
    await transport.close();
  }
});
