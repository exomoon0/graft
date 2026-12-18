// P1.7 watcher runs expose the shared Verified / Failed / Outcome unknown receipt status.
import assert from "node:assert/strict";
import test from "node:test";
import { lastRunOf } from "../dist/routine-run-status.js";

function store(runs) {
  return { listRoutineRuns: (_id, limit = 10) => runs.slice(0, limit) };
}

test("watcher lastRun carries the shared receipt status", () => {
  const at = "2026-12-18T10:00:00.000Z";
  assert.equal(
    lastRunOf(store([{ state: "completed", updatedAt: at }]), "r").receiptStatus,
    "verified",
  );
  assert.equal(
    lastRunOf(store([{ state: "failed", updatedAt: at, lastError: "boom" }]), "r").receiptStatus,
    "failed",
  );
  assert.equal(
    lastRunOf(store([{ state: "uncertain", updatedAt: at }]), "r").receiptStatus,
    "outcome_unknown",
  );
});
