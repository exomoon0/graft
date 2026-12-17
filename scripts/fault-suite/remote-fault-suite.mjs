#!/usr/bin/env node
// Independent fault suite for the Graft remote browser (viewer, leases, credentials, handoff
// receipts and a simulated 100 ms RTT / 3 Mbps network). Runs entirely on Oracle against the
// production compiled modules with fake CDP; no real Chrome, no network, no secrets printed.
// Usage: pnpm build && node scripts/fault-suite/remote-fault-suite.mjs [--json] [--skip-latency]
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runLatencyHarness } from "./latency.mjs";
import { leaseScenarios } from "./scenarios-lease.mjs";
import { viewerScenarios } from "./scenarios-viewer.mjs";

const argv = new Set(process.argv.slice(2));
const json = argv.has("--json");
const skipLatency = argv.has("--skip-latency");

if (argv.has("--help")) {
  process.stdout.write(
    "Usage: node scripts/fault-suite/remote-fault-suite.mjs [--json] [--skip-latency]\n" +
      "Requires a built workspace (pnpm build). Uses fake CDP and a loopback latency proxy.\n",
  );
  process.exit(0);
}

const required = [
  new URL("../../apps/daemon/dist/remote-view-server.js", import.meta.url),
  new URL("../../apps/daemon/dist/remote-tab-send.js", import.meta.url),
];
for (const url of required) {
  if (!existsSync(fileURLToPath(url))) {
    process.stderr.write("Missing built daemon modules; run pnpm build first.\n");
    process.exit(2);
  }
}

const results = [];
let failed = 0;

async function run(name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    const detail = typeof value === "string" ? value : undefined;
    results.push({
      scenario: name,
      ok: true,
      ms: Date.now() - started,
      ...(detail ? { detail } : {}),
      ...(value && typeof value === "object" ? { metrics: value } : {}),
    });
    if (!json) process.stdout.write(`PASS  ${name} (${Date.now() - started} ms)\n`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    results.push({ scenario: name, ok: false, ms: Date.now() - started, error: message });
    if (!json) process.stdout.write(`FAIL  ${name}: ${message}\n`);
  }
}

for (const [name, fn] of [...viewerScenarios, ...leaseScenarios]) await run(name, fn);
if (!skipLatency) await run("latency at 100 ms RTT / 3 Mbps (synthetic)", runLatencyHarness);

if (json) {
  process.stdout.write(
    JSON.stringify(
      {
        ok: failed === 0,
        failed,
        scenarios: results.length,
        results,
      },
      null,
      2,
    ) + "\n",
  );
} else {
  const latency = results.find((entry) => entry.scenario.startsWith("latency"));
  if (latency?.metrics) {
    const { firstFrameWarmMs, inputToVisibleMs, setup } = latency.metrics;
    process.stdout.write(`\nLatency setup: ${setup}\n`);
    process.stdout.write(
      `First-frame warm p95: ${firstFrameWarmMs.p95} ms (target <${firstFrameWarmMs.targetP95Ms} ms, samples ${JSON.stringify(firstFrameWarmMs.samples)})\n`,
    );
    process.stdout.write(
      `Input-to-visible p95: ${inputToVisibleMs.p95} ms (target <${inputToVisibleMs.targetP95Ms} ms, samples ${JSON.stringify(inputToVisibleMs.samples)})\n`,
    );
  }
  process.stdout.write(`\n${results.length - failed}/${results.length} scenarios passed.\n`);
}
process.exit(failed === 0 ? 0 : 1);
