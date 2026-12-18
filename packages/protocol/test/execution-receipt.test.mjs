// P1.7/P0.2 explicit Verified / Failed / Outcome unknown execution receipts and the formal
// receipt coverage matrix shared across CLI, SDK, MCP and watchers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ExecutionReceiptSchema,
  RECEIPT_COVERAGE_MATRIX,
  buildExecutionReceipt,
  executionReceiptStatus,
  receiptCoverageFor,
  receiptGuaranteeFor,
  watcherReceiptStatus,
  writeOutcomeReceiptStatus,
} from "../dist/index.js";

test("receipt coverage matrix formalizes every operation and surface truthfully", () => {
  const operations = RECEIPT_COVERAGE_MATRIX.map((row) => row.operation);
  for (const expected of [
    "tab.send",
    "browser.action",
    "browser_code.write",
    "mapped.call",
    "watcher.run",
  ])
    assert.ok(operations.includes(expected), expected);
  const allowedStatuses = new Set(["verified", "failed", "outcome_unknown"]);
  const allowedGuarantees = new Set([
    "durable_boundary",
    "checked_receipt",
    "structured_outcome",
    "not_exposed",
  ]);
  for (const row of RECEIPT_COVERAGE_MATRIX) {
    assert.equal(typeof row.consequential, "boolean");
    for (const surface of ["cli", "sdk", "mcp", "watcher"]) {
      const coverage = row.surfaces[surface];
      assert.ok(coverage, `${row.operation} ${surface}`);
      assert.ok(allowedGuarantees.has(coverage.guarantee));
      for (const status of coverage.statuses) assert.ok(allowedStatuses.has(status));
      if (coverage.guarantee === "not_exposed") assert.equal(coverage.statuses.length, 0);
      else assert.deepEqual([...coverage.statuses].sort(), [...allowedStatuses].sort());
    }
  }
  assert.equal(receiptGuaranteeFor("cli", "tab.send"), "durable_boundary");
  assert.equal(receiptGuaranteeFor("sdk", "tab.send"), "not_exposed");
  assert.equal(receiptGuaranteeFor("mcp", "browser.action"), "checked_receipt");
  assert.equal(receiptGuaranteeFor("watcher", "watcher.run"), "structured_outcome");
  assert.equal(receiptCoverageFor("cli", "mapped.call").guarantee, "checked_receipt");
});

test("receipt status maps checked action verdicts, write outcomes and watcher run states", () => {
  assert.equal(executionReceiptStatus({ ok: true }), "verified");
  assert.equal(executionReceiptStatus({ ok: false, error: "refused" }), "failed");
  assert.equal(
    executionReceiptStatus({ ok: false, error: "OUTCOME_UNKNOWN: maybe applied" }),
    "outcome_unknown",
  );
  assert.equal(
    executionReceiptStatus({
      ok: true,
      actionReceipt: { effect: "confirmed", verification: "not_observed" },
    }),
    "outcome_unknown",
  );
  assert.equal(
    executionReceiptStatus({
      ok: false,
      actionReceipt: { effect: "refused", verification: "not_observed" },
    }),
    "failed",
  );
  assert.equal(
    executionReceiptStatus({
      ok: false,
      actionReceipt: { effect: "unverifiable", outcome: "unknown", verification: "unknown" },
    }),
    "outcome_unknown",
  );
  assert.equal(
    executionReceiptStatus({ uncertain: { outcome: "outcome-unknown" } }),
    "outcome_unknown",
  );

  assert.equal(
    writeOutcomeReceiptStatus({ writeStatus: "applied", retryRule: "never", message: "ok" }),
    "verified",
  );
  assert.equal(
    writeOutcomeReceiptStatus({
      writeStatus: "not_applied",
      retryRule: "fix_input",
      message: "no",
    }),
    "failed",
  );
  assert.equal(
    writeOutcomeReceiptStatus({
      writeStatus: "may_have_applied",
      retryRule: "re_read_first",
      message: "?",
    }),
    "outcome_unknown",
  );
  assert.equal(writeOutcomeReceiptStatus(undefined), "outcome_unknown");

  assert.equal(watcherReceiptStatus("completed"), "verified");
  assert.equal(watcherReceiptStatus("failed"), "failed");
  assert.equal(watcherReceiptStatus("uncertain"), "outcome_unknown");
});

test("execution receipts are strict and carry the explicit status and guarantee", () => {
  const verified = buildExecutionReceipt({
    executionId: "req-1",
    operation: "tab.send",
    surface: "cli",
    ok: true,
    at: "2026-12-18T10:00:00.000Z",
  });
  ExecutionReceiptSchema.parse(verified);
  assert.equal(verified.status, "verified");
  assert.equal(verified.guarantee, "durable_boundary");
  assert.equal(verified.surface, "cli");

  const unknown = buildExecutionReceipt({
    executionId: "req-2",
    operation: "tab.send",
    surface: "cli",
    status: "outcome_unknown",
    error: "socket dropped",
  });
  assert.equal(unknown.status, "outcome_unknown");
  assert.equal(
    ExecutionReceiptSchema.safeParse({ ...verified, status: "trust-me" }).success,
    false,
  );
  assert.equal(ExecutionReceiptSchema.safeParse({ ...verified, extra: true }).success, false);
});

test("transport success and an explicit verified override cannot inflate unobserved effects", () => {
  const actionReceipt = { effect: "unverifiable", verification: "not_observed" };
  assert.equal(executionReceiptStatus({ ok: true, actionReceipt }), "outcome_unknown");
  assert.equal(
    buildExecutionReceipt({
      executionId: "synthetic",
      operation: "browser.action",
      surface: "mcp",
      ok: true,
      status: "verified",
      actionReceipt,
    }).status,
    "outcome_unknown",
  );
});
