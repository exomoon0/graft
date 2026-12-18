import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  OriginRateLimiter,
  createRateLimitedFetch,
  isLoopbackUrl,
  originOf,
  retryAfterFromHeaders,
} from "../dist/index.js";

function clocked(extra = {}) {
  const state = { now: 1_000_000 };
  const limiter = new OriginRateLimiter({
    path: ":memory:",
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    ...extra,
  });
  return { state, limiter };
}

test("origin normalization and loopback detection", () => {
  assert.equal(originOf("https://API.Example.com:443/path?q=1"), "https://api.example.com");
  assert.equal(originOf("example.com"), "https://example.com");
  assert.equal(originOf("ftp://example.com"), null);
  assert.equal(isLoopbackUrl("http://127.0.0.1:1234/x"), true);
  assert.equal(isLoopbackUrl("http://localhost:3000/"), true);
  assert.equal(isLoopbackUrl("http://[::1]:8080/"), true);
  assert.equal(isLoopbackUrl("https://api.example.com/"), false);
});

test("server Retry-After always wins over computed backoff", async () => {
  const { state, limiter } = clocked({ minSpacingMs: 0 });
  const decision = limiter.recordResponse("https://api.example/a", 429, {
    "Retry-After": "45",
  });
  assert.equal(decision.source, "retry-after");
  assert.equal(decision.waitMs, 45_000);
  assert.equal(decision.retryAfterMs, 45_000);
  const lease = await limiter.acquire("https://api.example/b");
  assert.equal(lease.waitedMs, 45_000);
  assert.equal(state.now, 1_000_000 + 45_000);
  limiter.close();
});

test("a short Retry-After still overrides a longer computed backoff", () => {
  const { limiter } = clocked({ minSpacingMs: 0, baseBackoffMs: 1_000, maxBackoffMs: 60_000 });
  limiter.recordResponse("https://api.example/a", 429);
  limiter.recordResponse("https://api.example/a", 429);
  limiter.recordResponse("https://api.example/a", 429);
  const computed = limiter.recordResponse("https://api.example/a", 429);
  assert.equal(computed.source, "backoff");
  assert.equal(computed.waitMs, 8_000);
  const server = limiter.recordResponse("https://api.example/a", 429, { "retry-after": "2" });
  assert.equal(server.source, "retry-after");
  assert.equal(server.waitMs, 2_000);
  limiter.close();
});

test("computed backoff grows exponentially without Retry-After and is capped", () => {
  const { state, limiter } = clocked({
    minSpacingMs: 0,
    baseBackoffMs: 100,
    maxBackoffMs: 500,
  });
  const waits = [];
  for (let index = 0; index < 4; index += 1) {
    const decision = limiter.recordResponse("https://api.example/a", 429);
    waits.push(decision.waitMs);
    state.now += decision.waitMs + 1;
  }
  assert.deepEqual(waits, [100, 200, 400, 500]);
  limiter.close();
});

test("HTTP-date Retry-After parses against the injected clock", () => {
  const now = Date.parse("2026-12-18T10:00:00.000Z");
  assert.equal(
    retryAfterFromHeaders({ "Retry-After": new Date(now + 3_000).toUTCString() }, now),
    3_000,
  );
  assert.equal(retryAfterFromHeaders({ "retry-after": "2" }, now), 2_000);
  assert.equal(retryAfterFromHeaders({}, now), null);
});

test("different origins are isolated", async () => {
  const { limiter } = clocked({ minSpacingMs: 0 });
  limiter.recordResponse("https://a.example/x", 429, { "Retry-After": "30" });
  assert.equal(limiter.remainingMs("https://a.example/y"), 30_000);
  assert.equal(limiter.remainingMs("https://b.example/x"), 0);
  const quick = await limiter.acquire("https://b.example/x");
  assert.equal(quick.waitedMs, 0);
  const blocked = await limiter.acquire("https://a.example/y");
  assert.equal(blocked.waitedMs, 30_000);
  limiter.close();
});

test("concurrent callers on one origin receive distinct serialized slots", async () => {
  const state = { now: 1_000_000 };
  const limiter = new OriginRateLimiter({
    path: ":memory:",
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    maxRequests: 10,
    windowMs: 1_000,
    minSpacingMs: 100,
  });
  const leases = await Promise.all(
    [1, 2, 3, 4].map(() => limiter.acquire("https://api.example/items")),
  );
  assert.deepEqual(
    leases.map((lease) => lease.waitedMs),
    [0, 100, 100, 100],
  );
  assert.equal(state.now, 1_000_300);
  limiter.close();
});

test("window cap spaces the burst after maxRequests", async () => {
  const state = { now: 1_000_000 };
  const limiter = new OriginRateLimiter({
    path: ":memory:",
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    maxRequests: 2,
    windowMs: 1_000,
    minSpacingMs: 0,
  });
  const leases = await Promise.all(
    [1, 2, 3].map(() => limiter.acquire("https://api.example/items")),
  );
  assert.deepEqual(
    leases.map((lease) => lease.waitedMs),
    [0, 0, 1_000],
  );
  limiter.close();
});

test("retry-after block persists across a close and reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-rate-limit-"));
  const path = join(directory, "rate-limit.sqlite");
  const state = { now: 5_000_000 };
  const first = new OriginRateLimiter({ path, clock: () => state.now, minSpacingMs: 0 });
  first.recordResponse("https://api.example/x", 429, { "Retry-After": "60" });
  first.close();
  const second = new OriginRateLimiter({
    path,
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    minSpacingMs: 0,
  });
  try {
    assert.equal(second.remainingMs("https://api.example/x"), 60_000);
    const lease = await second.acquire("https://api.example/y");
    assert.equal(lease.waitedMs, 60_000);
  } finally {
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("loopback traffic is never queued or recorded", async () => {
  const { limiter } = clocked();
  const lease = await limiter.acquire("http://127.0.0.1:4321/api");
  assert.equal(lease.loopback, true);
  assert.equal(lease.waitedMs, 0);
  const decision = limiter.recordResponse("http://localhost:4321/api", 429, {
    "Retry-After": "60",
  });
  assert.equal(decision.source, null);
  assert.equal(limiter.status().origins, 0);
  limiter.close();
});

test("retention and origin cap keep the table bounded", () => {
  const { state, limiter } = clocked({ maxOrigins: 2, retentionMs: 1_000 });
  limiter.recordResponse("https://a.example/", 200);
  limiter.recordResponse("https://b.example/", 200);
  limiter.recordResponse("https://c.example/", 200);
  assert.equal(limiter.status().origins, 2);
  state.now += 2_000;
  limiter.prune();
  assert.equal(limiter.status().origins, 0);
  limiter.close();
});

test("only the origin is stored, never a path or query", () => {
  const path = join(tmpdir(), `graft-rate-limit-${process.pid}.sqlite`);
  const stored = new OriginRateLimiter({ path, clock: () => 1_000_000 });
  try {
    stored.recordResponse("https://api.example/private/path?token=secret", 429, {
      "Retry-After": "10",
    });
    const db = new Database(path, { readonly: true });
    try {
      const rows = db.prepare("SELECT * FROM origin_limits").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].origin, "https://api.example");
      assert.equal(JSON.stringify(rows[0]).includes("secret"), false);
      assert.equal(JSON.stringify(rows[0]).includes("/private"), false);
    } finally {
      db.close();
    }
  } finally {
    stored.close();
    rmSync(path, { force: true });
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
  }
});

test("rate-limited fetch waits for Retry-After before the next request", async () => {
  const state = { now: 1_000_000 };
  const limiter = new OriginRateLimiter({
    path: ":memory:",
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    minSpacingMs: 0,
  });
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push({ url, at: state.now });
    return new globalThis.Response("limited", { status: 429, headers: { "retry-after": "5" } });
  };
  const limited = createRateLimitedFetch(fakeFetch, limiter);
  await limited("https://api.example/a");
  await limited("https://api.example/b");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].at - calls[0].at, 5_000);
  const loop = await limited("http://127.0.0.1:9/local");
  assert.equal(loop.status, 429);
  assert.equal(limiter.status().origins, 1);
  limiter.close();
});

test("an aborted acquire throws instead of sleeping through Retry-After", async () => {
  const { limiter } = clocked({ minSpacingMs: 0 });
  limiter.recordResponse("https://api.example/a", 429, { "Retry-After": "30" });
  const controller = new globalThis.AbortController();
  controller.abort();
  await assert.rejects(
    limiter.acquire("https://api.example/a", { signal: controller.signal }),
    (error) => error.name === "AbortError",
  );
  limiter.close();
});
