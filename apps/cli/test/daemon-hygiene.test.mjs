import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HousekeepingCache,
  hasFedCmDisabledFlag,
  hasOutcomeUnknownInChain,
  probeDevToolsActivePort,
  runBoundedShutdown,
  shouldUseWarmHealthProbe,
  validateLaunchConfig,
} from "../dist/daemon-hygiene.js";

test("HousekeepingCache serves cached value when whileHeld or noLaunch is set", async () => {
  let loads = 0;
  let clock = 1000;
  const cache = new HousekeepingCache({
    ttlMs: 5000,
    now: () => clock,
    load: async () => `v${++loads}`,
  });
  assert.equal(await cache.read({ noLaunch: true }), undefined);
  assert.equal(loads, 0);
  assert.equal(await cache.read(), "v1");
  clock = 9000;
  assert.equal(await cache.read({ whileHeld: true }), "v1");
  assert.equal(loads, 1);
  assert.equal(await cache.read(), "v2");
  assert.equal(loads, 2);
});

test("shouldUseWarmHealthProbe reuses only fresh healthy snapshots", () => {
  assert.equal(shouldUseWarmHealthProbe(undefined, 2000, 1000), false);
  assert.equal(shouldUseWarmHealthProbe({ ok: false, checkedAt: 900 }, 2000, 1000), false);
  assert.equal(shouldUseWarmHealthProbe({ ok: true, checkedAt: 900 }, 2000, 1000), true);
  assert.equal(shouldUseWarmHealthProbe({ ok: true, checkedAt: 1000 }, 2000, 3000), false);
});

test("validateLaunchConfig catches bad port, protocol, URL, and empty executablePath", () => {
  assert.equal(validateLaunchConfig({ port: 9222, url: "https://example.com" }).ok, true);
  const bad = validateLaunchConfig({
    port: 70000,
    url: "file:///etc/passwd",
    executablePath: "  ",
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
});

test("runBoundedShutdown enforces timeout ceiling", async () => {
  const fast = await runBoundedShutdown(async () => undefined, 200);
  assert.deepEqual(fast, { completed: true, timedOut: false });
  const slow = await runBoundedShutdown(
    () => new Promise((resolve) => setTimeout(resolve, 200)),
    30,
  );
  assert.deepEqual(slow, { completed: false, timedOut: true });
});

test("hasFedCmDisabledFlag detects FedCm inside --disable-blink-features", () => {
  assert.equal(
    hasFedCmDisabledFlag(["/usr/bin/chrome --disable-blink-features=AutomationControlled,FedCm"]),
    true,
  );
  assert.equal(hasFedCmDisabledFlag(["/usr/bin/chrome --no-first-run"]), false);
});

test("hasOutcomeUnknownInChain walks cause chain safely including cycles", () => {
  const inner = new Error("upstream failed", { cause: { code: "outcome_unknown" } });
  const outer = new Error("wrapped", { cause: inner });
  assert.equal(hasOutcomeUnknownInChain(outer), true);

  const cyclic = { code: "other" };
  cyclic.cause = cyclic;
  assert.equal(hasOutcomeUnknownInChain(cyclic), false);
});

test("probeDevToolsActivePort reads port and wsPath without modifying disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-dt-probe-"));
  try {
    const missing = await probeDevToolsActivePort(dir);
    assert.equal(missing.found, false);
    writeFileSync(join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/abc\n");
    const present = await probeDevToolsActivePort(dir);
    assert.equal(present.found, true);
    assert.equal(present.port, 9222);
    assert.equal(present.wsPath, "/devtools/browser/abc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
