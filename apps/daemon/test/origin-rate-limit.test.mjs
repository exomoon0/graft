import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OriginRateLimiter } from "@graft/utilities";
import { createGraftHostHandler } from "../dist/host-requests.js";
import { coreReliabilityFields } from "../dist/core-reliability.js";
import { sharedDispatcherGuard, stopSharedDispatcherGuard } from "../dist/dispatcher-guard.js";
import {
  closeSharedOriginRateLimiter,
  originRateLimiterStatus,
  rateLimitOriginPath,
  rateLimitRequest,
  rateLimitSiteUrl,
  sharedOriginRateLimiter,
  useOriginRateLimiter,
} from "../dist/origin-rate-limit.js";

function fakeLimiter() {
  const state = { now: 1_000_000 };
  const limiter = new OriginRateLimiter({
    path: ":memory:",
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
    minSpacingMs: 0,
  });
  return { state, limiter };
}

test("daemon host request records Retry-After and blocks the next acquire", async () => {
  const { state, limiter } = fakeLimiter();
  useOriginRateLimiter(limiter);
  try {
    const recorded = await rateLimitRequest({
      rateLimit: "record",
      url: "https://api.example/private?token=secret",
      status: 429,
      retryAfter: "12",
    });
    assert.equal(recorded.ok, true);
    assert.equal(recorded.decision.source, "retry-after");
    assert.equal(recorded.decision.waitMs, 12_000);
    const beforeStatus = await rateLimitRequest({ rateLimit: "status" });
    assert.equal(beforeStatus.status.origins, 1);
    assert.equal(beforeStatus.status.blocked, 1);
    assert.equal(originRateLimiterStatus().origins, 1);
    const before = state.now;
    const acquired = await rateLimitRequest({
      rateLimit: "acquire",
      url: "https://api.example/other",
    });
    assert.equal(acquired.ok, true);
    assert.equal(state.now - before, 12_000);
    const afterStatus = await rateLimitRequest({ rateLimit: "status" });
    assert.equal(afterStatus.status.origins, 1);
    assert.equal(afterStatus.status.blocked, 0);
    const guard = sharedDispatcherGuard();
    await guard.checkNow();
    const fields = coreReliabilityFields();
    assert.equal(fields.rateLimiter.origins, 1);
    assert.equal(fields.wakeGuard.checks, 1);
    assert.equal(fields.wakeGuard.resets, 0);
  } finally {
    useOriginRateLimiter(undefined);
    limiter.close();
    await stopSharedDispatcherGuard();
  }
});

test("the shared host handler serves engine rateLimit requests", async () => {
  const { limiter } = fakeLimiter();
  useOriginRateLimiter(limiter);
  try {
    const handler = createGraftHostHandler({ source: "external" });
    const acquired = await handler(
      { rateLimit: "acquire", url: "https://shop.example/items" },
      { source: "external", scope: "session" },
    );
    assert.equal(acquired.ok, true);
    assert.equal(acquired.origin, "https://shop.example");
    const loopback = await handler(
      { rateLimit: "acquire", url: "http://127.0.0.1:1234/items" },
      { source: "external", scope: "session" },
    );
    assert.equal(loopback.loopback, true);
  } finally {
    useOriginRateLimiter(undefined);
    limiter.close();
  }
});

test("shared limiter path is private, loopback-safe and closable", () => {
  assert.match(rateLimitOriginPath("/tmp/graft-test"), /utilities[\\/]rate-limit\.sqlite$/);
  assert.equal(rateLimitSiteUrl("www.reddit.com/r/x"), "https://www.reddit.com");
  assert.equal(rateLimitSiteUrl("http://127.0.0.1:3000"), undefined);
  const directory = mkdtempSync(join(tmpdir(), "graft-daemon-limit-"));
  try {
    const limiter = sharedOriginRateLimiter(directory);
    assert.equal(sharedOriginRateLimiter(), limiter);
    closeSharedOriginRateLimiter();
    assert.equal(originRateLimiterStatus(), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
