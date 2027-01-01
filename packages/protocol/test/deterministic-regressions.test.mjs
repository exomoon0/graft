// Tiny zero-model, zero-network regressions for the rules an agent must never break:
// a commit with an unknown outcome is not replayed, a wrong or unseen page never counts as
// success, and a claim from another session or scope cannot smuggle in a verified result.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ContinuationExpectedSchema,
  ContinuationUncertainSchema,
  executionReceiptStatus,
  writeOutcomeOf,
  writeOutcomeReceiptStatus,
} from "../dist/index.js";

test("a timeout after a commit stays outcome_unknown, never verified or failed-and-retryable", () => {
  for (const error of ["TIMEOUT waiting for the order page", "socket disconnect after submit"]) {
    assert.equal(executionReceiptStatus({ ok: false, error }), "outcome_unknown", error);
    // Even a receipt that claims success cannot hide a timeout on the same call.
    assert.equal(
      executionReceiptStatus({
        ok: false,
        error,
        actionReceipt: { effect: "confirmed", verification: "satisfied" },
      }),
      "outcome_unknown",
      error,
    );
  }
  const maybe = { writeStatus: "may_have_applied", retryRule: "never", message: "timed out" };
  assert.equal(writeOutcomeReceiptStatus(maybe), "outcome_unknown");
  assert.deepEqual(writeOutcomeOf({ writeOutcome: maybe })?.retryRule, "never");
});

test("an unreadable or invented retry rule is ignored instead of read as permission to repeat", () => {
  const bad = { writeStatus: "may_have_applied", retryRule: "yolo", message: "?" };
  assert.equal(writeOutcomeOf({ writeOutcome: bad }), undefined);
  assert.equal(writeOutcomeReceiptStatus(writeOutcomeOf({ writeOutcome: bad })), "outcome_unknown");
  assert.equal(writeOutcomeOf({ writeOutcome: "applied" }), undefined);
});

test("wrong-record: an action that changed nothing or hit another target is not verified", () => {
  assert.equal(
    executionReceiptStatus({
      ok: true,
      actionReceipt: { effect: "suspected_noop", outcome: "unchanged", verification: "unknown" },
    }),
    "failed",
  );
  // A state that was already true before the click is not proof that this click did the work.
  assert.notEqual(
    executionReceiptStatus({
      ok: true,
      actionReceipt: { effect: "opened_tab", verification: "preexisting" },
    }),
    "verified",
  );
  assert.notEqual(
    executionReceiptStatus({
      ok: true,
      actionReceipt: { effect: "opened_tab", verification: "not_requested" },
    }),
    "verified",
  );
});

test("incomplete or stale page: an unobserved postcondition never becomes verified", () => {
  for (const verification of ["not_observed", "unknown"]) {
    assert.equal(
      executionReceiptStatus({
        ok: true,
        actionReceipt: { effect: "unverifiable", outcome: "unknown", verification },
      }),
      "outcome_unknown",
      verification,
    );
  }
  assert.equal(
    executionReceiptStatus({
      ok: true,
      actionReceipt: { effect: "confirmed", verification: "not_observed", documentEpoch: 3 },
    }),
    "outcome_unknown",
  );
  // A malformed receipt (extra field, wrong type) fails closed rather than passing as ok.
  assert.equal(
    executionReceiptStatus({ ok: true, actionReceipt: { effect: "confirmed", stale: true } }),
    "outcome_unknown",
  );
  assert.equal(executionReceiptStatus({ ok: true, actionReceipt: "done" }), "outcome_unknown");
});

test("session and scope isolation: continuation records reject smuggled fields and bad steps", () => {
  assert.equal(
    ContinuationExpectedSchema.safeParse({ origin: "https://shop.example", account: "a@x.test" })
      .success,
    true,
  );
  assert.equal(
    ContinuationExpectedSchema.safeParse({ origin: "https://shop.example", cookies: "sid=1" })
      .success,
    false,
    "extra scope fields such as cookies are refused",
  );
  const uncertain = { outcome: "outcome-unknown", stepId: "s1", reason: "r", next: "ask_human" };
  assert.equal(ContinuationUncertainSchema.safeParse(uncertain).success, true);
  assert.equal(
    ContinuationUncertainSchema.safeParse({ ...uncertain, next: "retry_now" }).success,
    false,
    "an uncertain step can only inspect or ask a human",
  );
  assert.equal(
    ContinuationUncertainSchema.safeParse({ ...uncertain, outcome: "verified" }).success,
    false,
  );
});
