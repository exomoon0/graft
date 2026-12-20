// Health pings forward the engine's optional ad-block telemetry and per-site blocked counts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CoreHealthResultSchema,
  ENGINE_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { HealthPings } from "../dist/health-ping.js";

test("health pings forward blocked telemetry and optional per-site blocked counts", async () => {
  const pings = new HealthPings();
  const report = await pings.ping((body) => {
    pings.handleReply({
      kind: "browser.host.result",
      requestId: body.requestId,
      ok: true,
      result: {
        nonce: body.nonce,
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        siteHealth: [
          {
            site: "shop.example",
            samples: 2,
            successCount: 1,
            rateLimitCount: 0,
            errorCount: 1,
            medianLatencyMs: 40,
            blockedCount: 3,
          },
        ],
        adBlock: {
          blocked: 3,
          sessions: [{ session: "chat-1", blocked: 3 }],
          sites: [{ site: "shop.example", blockedCount: 3 }],
        },
      },
    });
    return true;
  });
  assert.deepEqual(report.siteHealth?.[0], {
    site: "shop.example",
    samples: 2,
    successCount: 1,
    rateLimitCount: 0,
    errorCount: 1,
    medianLatencyMs: 40,
    blockedCount: 3,
  });
  assert.deepEqual(report.adBlock, {
    blocked: 3,
    sessions: [{ session: "chat-1", blocked: 3 }],
    sites: [{ site: "shop.example", blockedCount: 3 }],
  });
  const parsed = CoreHealthResultSchema.parse({
    kind: "core.health.result",
    requestId: randomUUID(),
    ok: report.ok,
    daemon: true,
    extension: report.extension,
    engine: report.engine,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    ms: report.ms,
    ...(report.siteHealth ? { siteHealth: report.siteHealth } : {}),
    ...(report.adBlock ? { adBlock: report.adBlock } : {}),
  });
  assert.deepEqual(parsed.adBlock, report.adBlock);
  assert.equal(parsed.siteHealth?.[0]?.blockedCount, 3);
});

test("malformed ad-block telemetry is dropped instead of failing the health reply", async () => {
  const pings = new HealthPings();
  const report = await pings.ping((body) => {
    pings.handleReply({
      kind: "browser.host.result",
      requestId: body.requestId,
      ok: true,
      result: {
        nonce: body.nonce,
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        adBlock: { blocked: "bad", sessions: [], sites: [] },
      },
    });
    return true;
  });
  assert.equal(report.ok, true);
  assert.equal(report.adBlock, undefined);
});
