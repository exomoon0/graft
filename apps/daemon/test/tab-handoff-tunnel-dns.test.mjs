// Tunnel DNS propagation wait: a fresh trycloudflare host is printed before Cloudflare
// DNS resolves it, so spawnEphemeralTunnel polls dns.lookup (bounded, injected fakes
// here) before handing the URL out — an immediate open caches ENOTFOUND on macOS.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { spawnEphemeralTunnel, waitForTunnelDns } from "../dist/tab-handoff-tunnel.js";

test("waitForTunnelDns polls until DNS resolves, and stops at the timeout", async () => {
  // Resolves on the third poll: two ENOTFOUNDs (propagation lag), then an address.
  let clock = 0;
  let calls = 0;
  const resolved = await waitForTunnelDns("x-y-z.trycloudflare.com", {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 5_000,
    intervalMs: 250,
    lookup: async () => {
      calls++;
      if (calls < 3) throw new Error("ENOTFOUND");
      return "203.0.113.7";
    },
  });
  assert.equal(resolved, true);
  assert.equal(calls, 3);

  // Never resolves: bounded by the timeout, returns false (caller still hands out the URL).
  clock = 0;
  calls = 0;
  const timedOut = await waitForTunnelDns("never.trycloudflare.com", {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 1_000,
    intervalMs: 250,
    lookup: async () => {
      calls++;
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(timedOut, false);
  assert.ok(calls >= 2 && calls <= 6, `bounded polls, got ${calls}`);
  assert.ok(clock <= 1_000, `stopped at the deadline, clock ${clock}`);
});

test("spawnEphemeralTunnel does not return the URL until its DNS resolves", async () => {
  const order = [];
  let lookups = 0;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    void Promise.resolve().then(() =>
      child.stderr.emit("data", Buffer.from("INF https://slow-dns.trycloudflare.com ready\n")),
    );
    return child;
  };
  const tunnel = await spawnEphemeralTunnel("http://127.0.0.1:9999/h/t", "cloudflared", fakeSpawn, {
    sleep: async () => undefined,
    lookup: async (host) => {
      lookups++;
      order.push(`lookup:${host}`);
      if (lookups < 3) throw new Error("ENOTFOUND");
      order.push("resolved");
      return "203.0.113.7";
    },
  });
  assert.equal(tunnel.publicUrl, "https://slow-dns.trycloudflare.com");
  assert.deepEqual(order, [
    "lookup:slow-dns.trycloudflare.com",
    "lookup:slow-dns.trycloudflare.com",
    "lookup:slow-dns.trycloudflare.com",
    "resolved",
  ]);
  tunnel.stop();
});
