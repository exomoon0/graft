// Independent isolated Oracle functional QA for Persistent Personal Software
// (Graft Patch pages + isolated SQLite state + watcher/job lifecycle).
// Covers: wrong-account isolation, stale/offline source handling, daemon restart recovery,
// revision swaps/rollback, zero duplicated jobs/events, full install -> run -> pause/resume
// -> upgrade -> revoke -> uninstall (keep vs erase) lifecycle, safety gates, and UI checks.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startPatchesServer } from "../dist/patches-server.js";
import { PatchAppsRuntime } from "../dist/patch-apps-runtime.js";

const EXAMPLE_DIR = fileURLToPath(
  new URL("../../../examples/patches/durable-watchlist", import.meta.url),
);

const ALICE = { ownerPrincipal: "user:alice", profileId: "profile-personal" };
const BOB = { ownerPrincipal: "user:bob", profileId: "profile-personal" };
const ALICE_WORK = { ownerPrincipal: "user:alice", profileId: "profile-work" };

function baseManifest(overrides = {}) {
  return {
    manifestVersion: 1,
    appId: "durable-watchlist",
    slug: "durable-watchlist",
    name: "Durable Watchlist",
    version: "1.0.0",
    schemaVersion: 1,
    entry: "index.html",
    permissions: {
      operations: [{ site: "quotes.example", operation: "get-quote", effect: "read" }],
      accounts: ["acct-a"],
      entities: ["watched_item"],
      schedules: [
        {
          scheduleId: "poll-quotes",
          intervalMs: 60_000,
          targetEntity: "watched_item",
          site: "quotes.example",
          operation: "get-quote",
        },
      ],
    },
    ...overrides,
  };
}

function httpReq(port, { method = "GET", path, headers = {}, body } = {}) {
  return new Promise((resolveReq, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "sec-fetch-site": "same-origin",
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolveReq({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function createEnv({ readSource, ownerForReq, clock } = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "graft-persistent-qa-"));
  await cp(EXAMPLE_DIR, join(dataDirectory, "patches", "durable-watchlist"), { recursive: true });
  const calls = [];
  const runtime = new PatchAppsRuntime({
    dataDirectory,
    clock,
    readSource:
      readSource ??
      (async (req) => {
        calls.push(req);
        return {
          value: { price: 100, unit: "USD" },
          sourceUrl: `https://quotes.example/items/${String(req.params.symbol ?? "default")}`,
        };
      }),
  });
  const server = await startPatchesServer({
    dataDirectory,
    appsApi: {
      runtime,
      resolveOwner:
        ownerForReq ??
        ((req) => {
          const principal = req.headers["x-test-principal"];
          const profile = req.headers["x-test-profile"];
          if (typeof principal === "string" && typeof profile === "string") {
            return { ownerPrincipal: principal, profileId: profile };
          }
          return ALICE;
        }),
    },
  });
  return {
    dataDirectory,
    runtime,
    server,
    calls,
    async close() {
      await server.close();
      runtime.close();
    },
    async cleanup() {
      await server.close();
      runtime.close();
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
}

test("QA 1: manifest safety gates reject writes, wildcards, secrets, and executable migrations", async () => {
  const env = await createEnv();
  try {
    // Reject non-read effect (remote writes forbidden)
    const writeRes = await httpReq(env.server.port, {
      method: "POST",
      path: "/patches/api/apps/install",
      body: {
        manifest: baseManifest({
          permissions: {
            ...baseManifest().permissions,
            operations: [{ site: "quotes.example", operation: "place-order", effect: "write" }],
            schedules: [],
          },
        }),
      },
    });
    assert.equal(writeRes.status, 400);
    assert.match(writeRes.json.error, /read/i);

    // Reject wildcard sites/accounts
    const wildRes = await httpReq(env.server.port, {
      method: "POST",
      path: "/patches/api/apps/install",
      body: {
        manifest: baseManifest({
          permissions: {
            ...baseManifest().permissions,
            accounts: ["*"],
          },
        }),
      },
    });
    assert.equal(wildRes.status, 400);
    assert.match(wildRes.json.error, /wildcard/i);

    // Reject ambient secret fields in manifest
    const secretRes = await httpReq(env.server.port, {
      method: "POST",
      path: "/patches/api/apps/install",
      body: {
        manifest: baseManifest({
          permissions: {
            ...baseManifest().permissions,
            schedules: [
              {
                scheduleId: "poll-secret",
                intervalMs: 60_000,
                targetEntity: "watched_item",
                site: "quotes.example",
                operation: "get-quote",
                params: { api_key: "leaked" },
              },
            ],
          },
        }),
      },
    });
    assert.equal(secretRes.status, 400);
    assert.match(secretRes.json.error, /secret/i);

    // Reject executable JS code inside declarative migration defaultValue
    const codeRes = await httpReq(env.server.port, {
      method: "POST",
      path: "/patches/api/apps/install",
      body: {
        manifest: baseManifest({
          migrations: [
            {
              fromVersion: 1,
              toVersion: 2,
              steps: [
                {
                  kind: "addField",
                  entity: "watched_item",
                  field: "note",
                  defaultValue: "eval('pwn')",
                },
              ],
            },
          ],
        }),
      },
    });
    assert.equal(codeRes.status, 400);
    assert.match(codeRes.json.error, /executable/i);

    // Reject cross-site Fetch Metadata
    const crossSite = await httpReq(env.server.port, {
      method: "GET",
      path: "/patches/api/apps",
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);
  } finally {
    await env.cleanup();
  }
});

test("QA 2: wrong-account, cross-profile, and cross-owner isolation fail closed", async () => {
  const env = await createEnv();
  try {
    const installed = await httpReq(env.server.port, {
      method: "POST",
      path: "/patches/api/apps/install",
      headers: { "x-test-principal": ALICE.ownerPrincipal, "x-test-profile": ALICE.profileId },
      body: { manifest: baseManifest() },
    });
    assert.equal(installed.status, 201);
    const instanceId = installed.json.instance.instanceId;

    // Add valid item for acct-a
    const added = await httpReq(env.server.port, {
      method: "POST",
      path: `/patches/api/apps/${instanceId}/items`,
      headers: { "x-test-principal": ALICE.ownerPrincipal, "x-test-profile": ALICE.profileId },
      body: {
        entity: "watched_item",
        key: "sensor-1",
        title: "Sensor 1",
        account: "acct-a",
        site: "quotes.example",
        operation: "get-quote",
        params: { symbol: "S1" },
        sourceUrl: "https://quotes.example/s1",
      },
    });
    assert.equal(added.status, 200);

    // Wrong account on mutation -> 403
    const wrongAcctMut = await httpReq(env.server.port, {
      method: "POST",
      path: `/patches/api/apps/${instanceId}/items`,
      headers: { "x-test-principal": ALICE.ownerPrincipal, "x-test-profile": ALICE.profileId },
      body: {
        entity: "watched_item",
        key: "sensor-2",
        title: "Sensor 2",
        account: "acct-b",
        site: "quotes.example",
        operation: "get-quote",
      },
    });
    assert.equal(wrongAcctMut.status, 403);

    // Wrong account on refresh -> 403, source never called
    const wrongAcctRefresh = await httpReq(env.server.port, {
      method: "POST",
      path: `/patches/api/apps/${instanceId}/refresh`,
      headers: { "x-test-principal": ALICE.ownerPrincipal, "x-test-profile": ALICE.profileId },
      body: { key: "sensor-1", account: "acct-b" },
    });
    assert.equal(wrongAcctRefresh.status, 403);
    assert.equal(env.calls.length, 0);

    // Unsafe javascript: sourceUrl -> 400
    const badUrl = await httpReq(env.server.port, {
      method: "POST",
      path: `/patches/api/apps/${instanceId}/items`,
      headers: { "x-test-principal": ALICE.ownerPrincipal, "x-test-profile": ALICE.profileId },
      body: {
        entity: "watched_item",
        key: "bad-url",
        title: "Bad URL",
        account: "acct-a",
        site: "quotes.example",
        operation: "get-quote",
        sourceUrl: "javascript:alert(1)",
      },
    });
    assert.equal(badUrl.status, 400);

    // Cross-owner (Bob) cannot read Alice's state -> 403
    const bobRead = await httpReq(env.server.port, {
      method: "GET",
      path: `/patches/api/apps/${instanceId}/state`,
      headers: { "x-test-principal": BOB.ownerPrincipal, "x-test-profile": BOB.profileId },
    });
    assert.equal(bobRead.status, 403);

    // Cross-profile (Alice work profile) cannot read Alice personal instance -> 403
    const workRead = await httpReq(env.server.port, {
      method: "GET",
      path: `/patches/api/apps/${instanceId}/state`,
      headers: {
        "x-test-principal": ALICE_WORK.ownerPrincipal,
        "x-test-profile": ALICE_WORK.profileId,
      },
    });
    assert.equal(workRead.status, 403);
  } finally {
    await env.cleanup();
  }
});

test("QA 3: stale/offline source keeps last good value intact and tracks error separately", async () => {
  let step = 0;
  let now = Date.parse("2027-01-02T00:00:00.000Z");
  const env = await createEnv({
    clock: () => now,
    readSource: async () => {
      step += 1;
      if (step === 1) return { value: { price: 100 }, sourceUrl: "https://quotes.example/s1" };
      if (step === 2) return { value: null, offline: true, error: "network offline (503)" };
      if (step === 3) return { value: null, stale: true, error: "source cache stale" };
      return { value: { price: 112.5 }, sourceUrl: "https://quotes.example/s1" };
    },
  });
  try {
    const inst = env.runtime.install(ALICE, baseManifest());
    env.runtime.upsertItem(ALICE, inst.instanceId, {
      entity: "watched_item",
      key: "item-1",
      title: "Widget",
      account: "acct-a",
      site: "quotes.example",
      operation: "get-quote",
      condition: "price < 120",
      sourceUrl: "https://quotes.example/s1",
    });

    // 1. Good refresh
    await env.runtime.refresh(ALICE, inst.instanceId);
    const s1 = env.runtime.readState(ALICE, inst.instanceId);
    assert.deepEqual(s1.items[0].lastGoodValue, { price: 100 });
    const firstGoodAt = s1.items[0].lastGoodAt;
    assert.equal(s1.items[0].errorState, null);

    // 2. Offline failure preserves lastGoodValue & lastGoodAt and records backoff
    now += 10_000;
    await env.runtime.refresh(ALICE, inst.instanceId);
    const s2 = env.runtime.readState(ALICE, inst.instanceId);
    assert.deepEqual(s2.items[0].lastGoodValue, { price: 100 });
    assert.equal(s2.items[0].lastGoodAt, firstGoodAt);
    assert.equal(s2.items[0].errorKind, "offline");
    assert.match(s2.items[0].errorState, /offline/);
    assert.equal(s2.jobs[0].consecutiveFailures, 1);
    assert.equal(s2.jobs[0].backoffMs, 60_000);

    // 3. Stale source doubles backoff and still preserves lastGoodValue
    now += 65_000;
    await env.runtime.refresh(ALICE, inst.instanceId);
    const s3 = env.runtime.readState(ALICE, inst.instanceId);
    assert.deepEqual(s3.items[0].lastGoodValue, { price: 100 });
    assert.equal(s3.items[0].errorKind, "stale");
    assert.equal(s3.jobs[0].consecutiveFailures, 2);
    assert.equal(s3.jobs[0].backoffMs, 120_000);

    // 4. Recovery updates value, computes delta, clears error, resets backoff
    now += 125_000;
    await env.runtime.refresh(ALICE, inst.instanceId);
    const s4 = env.runtime.readState(ALICE, inst.instanceId);
    assert.deepEqual(s4.items[0].lastGoodValue, { price: 112.5 });
    assert.equal(s4.items[0].changeDelta, 12.5);
    assert.equal(s4.items[0].errorState, null);
    assert.equal(s4.jobs[0].consecutiveFailures, 0);
    assert.equal(s4.jobs[0].backoffMs, 0);
    assert.equal(s4.history.length, 4);
  } finally {
    await env.cleanup();
  }
});

test("QA 4: restart recovery releases crashed in-flight jobs and prevents duplicate overlaps", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "graft-restart-qa-"));
  let now = Date.parse("2027-01-02T01:00:00.000Z");
  let callCount = 0;

  try {
    // Session 1: install, add item, simulate mid-flight crash (stuck inFlightRunId + overdue slot)
    const rt1 = new PatchAppsRuntime({
      dataDirectory,
      clock: () => now,
      readSource: async () => ({ value: { price: 50 } }),
    });
    const inst = rt1.install(ALICE, baseManifest());
    rt1.upsertItem(ALICE, inst.instanceId, {
      entity: "watched_item",
      key: "item-1",
      title: "Recovered Item",
      account: "acct-a",
      site: "quotes.example",
      operation: "get-quote",
    });
    assert.equal(rt1.store.tryClaimJob(inst.instanceId, "poll-quotes", "item-1", "crashed-run"), true);
    rt1.close();

    // Advance clock 30 minutes (downtime)
    now += 30 * 60_000;

    // Session 2: reopen fresh runtime, verify recovery + zero overlap on concurrent refreshes
    let releaseRead;
    const rt2 = new PatchAppsRuntime({
      dataDirectory,
      clock: () => now,
      readSource: async () => {
        callCount += 1;
        await new Promise((resolve) => {
          releaseRead = resolve;
        });
        return { value: { price: 77 } };
      },
    });
    const rec = rt2.recover();
    assert.equal(rec.instancesRecovered, 1);
    assert.equal(rec.jobsReleased, 1);

    // Fire two concurrent refreshes; only one should actually run
    const p1 = rt2.refresh(ALICE, inst.instanceId);
    const p2 = rt2.refresh(ALICE, inst.instanceId);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(callCount, 1);
    releaseRead();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.succeeded + r2.succeeded, 1);
    assert.equal(r1.skippedOverlap + r2.skippedOverlap, 1);

    const state = rt2.readState(ALICE, inst.instanceId);
    assert.equal(state.history.length, 1);
    assert.deepEqual(state.items[0].lastGoodValue, { price: 77 });
    rt2.close();
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("QA 5: atomic upgrade migrates schema, preserves instanceId, and rollback restores prior revision", async () => {
  const env = await createEnv();
  try {
    const inst = env.runtime.install(ALICE, baseManifest());
    const stableId = inst.instanceId;
    env.runtime.upsertItem(ALICE, stableId, {
      entity: "watched_item",
      key: "item-1",
      title: "Alpha",
      account: "acct-a",
      site: "quotes.example",
      operation: "get-quote",
    });
    await env.runtime.refresh(ALICE, stableId);

    // Failing upgrade (missing migration path) leaves v1 intact
    assert.throws(
      () =>
        env.runtime.upgrade(
          ALICE,
          stableId,
          baseManifest({ version: "2.0.0", schemaVersion: 2 }),
        ),
      /migration path/i,
    );
    assert.equal(env.runtime.readState(ALICE, stableId).instance.schemaVersion, 1);

    // Valid declarative upgrade adds currency field and preserves instanceId
    const upgraded = env.runtime.upgrade(
      ALICE,
      stableId,
      baseManifest({
        version: "2.0.0",
        schemaVersion: 2,
        migrations: [
          {
            fromVersion: 1,
            toVersion: 2,
            steps: [
              { kind: "addField", entity: "watched_item", field: "currency", defaultValue: "USD" },
              { kind: "renameField", entity: "watched_item", from: "price", to: "amount" },
            ],
          },
        ],
      }),
    );
    assert.equal(upgraded.instanceId, stableId);
    assert.equal(upgraded.activeRevision, 2);
    assert.equal(upgraded.schemaVersion, 2);
    const s2 = env.runtime.readState(ALICE, stableId);
    assert.deepEqual(s2.items[0].lastGoodValue, { unit: "USD", currency: "USD", amount: 100 });

    // Rollback restores revision 1 manifest & pre-migration SQLite snapshot
    const rolled = env.runtime.rollback(ALICE, stableId);
    assert.equal(rolled.instanceId, stableId);
    assert.equal(rolled.activeRevision, 1);
    assert.equal(rolled.schemaVersion, 1);
    const sBack = env.runtime.readState(ALICE, stableId);
    assert.deepEqual(sBack.items[0].lastGoodValue, { price: 100, unit: "USD" });
  } finally {
    await env.cleanup();
  }
});

test("QA 6: full lifecycle pause/resume, revoke drops in-flight writes, uninstall keep vs erase", async () => {
  let releaseDelayed;
  const env = await createEnv({
    readSource: async (req) => {
      if (req.params.delay) {
        await new Promise((resolve) => {
          releaseDelayed = resolve;
        });
      }
      return { value: { price: 42 } };
    },
  });
  try {
    // Instance A: pause -> resume -> in-flight revoke -> uninstall keep
    const instA = env.runtime.install(ALICE, baseManifest({ appId: "watch-keep" }));
    env.runtime.upsertItem(ALICE, instA.instanceId, {
      entity: "watched_item",
      key: "k1",
      title: "Keep Me",
      account: "acct-a",
      site: "quotes.example",
      operation: "get-quote",
      params: { delay: true },
    });

    env.runtime.pause(ALICE, instA.instanceId);
    assert.equal(env.runtime.readState(ALICE, instA.instanceId).instance.status, "paused");
    await assert.rejects(() => env.runtime.refresh(ALICE, instA.instanceId));

    env.runtime.resume(ALICE, instA.instanceId);
    assert.equal(env.runtime.readState(ALICE, instA.instanceId).instance.status, "active");

    // Start refresh, revoke before source resolves -> late result ignored
    const inflight = env.runtime.refresh(ALICE, instA.instanceId);
    await new Promise((r) => setTimeout(r, 20));
    env.runtime.revoke(ALICE, instA.instanceId);
    releaseDelayed();
    const res = await inflight;
    assert.equal(res.ignoredRevoked, 1);
    assert.equal(res.succeeded, 0);
    assert.equal(env.runtime.readState(ALICE, instA.instanceId).history.length, 0);

    const kept = env.runtime.uninstall(ALICE, instA.instanceId, "keep");
    assert.equal(kept.dataErased, false);
    assert.equal(kept.instance.status, "uninstalled");
    assert.equal(existsSync(env.runtime.store.instanceDbPath(instA.instanceId)), true);

    // Instance B: uninstall erase deletes isolated DB completely
    const instB = env.runtime.install(ALICE, baseManifest({ appId: "watch-erase", slug: "watch-erase" }));
    const dbPathB = env.runtime.store.instanceDbPath(instB.instanceId);
    assert.equal(existsSync(dbPathB), true);
    const erased = env.runtime.uninstall(ALICE, instB.instanceId, "erase");
    assert.equal(erased.dataErased, true);
    assert.equal(existsSync(dbPathB), false);
  } finally {
    await env.cleanup();
  }
});

test("QA 7: durable-watchlist UI assets are compact, XSS-safe, and free of AI/chat branding", async () => {
  const env = await createEnv();
  try {
    const htmlRes = await fetch(`${env.server.origin}/patches/durable-watchlist/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Durable Watchlist/);
    assert.match(html, /Last Good Refresh/);
    assert.match(html, /Offline \/ Error/);
    assert.doesNotMatch(html, /\b(chatbot|llm|gpt|prompt|copilot|ai assistant)\b/i);

    const jsRes = await fetch(`${env.server.origin}/patches/durable-watchlist/app.js`);
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();
    assert.doesNotMatch(js, /\.innerHTML\b/);
    assert.match(js, /textContent/);
    assert.match(js, /safeHref/);

    const manifestRaw = await readFile(join(EXAMPLE_DIR, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw);
    const installed = env.runtime.install(ALICE, manifest);
    assert.equal(installed.slug, "durable-watchlist");
  } finally {
    await env.cleanup();
  }
});
