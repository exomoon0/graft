import assert from "node:assert/strict";
import test from "node:test";
import { handoffCheckpointsOf, observedPageReadOf } from "../dist/receipt-checkpoints.js";

test("checkpoint projection omits choices, order details, confirmation and cell return values", () => {
  const result = handoffCheckpointsOf({
    value: { steps: [{ action: { op: "handoff" }, handoffDecision: "done" }] },
    steps: [
      {
        action: {
          op: "handoff",
          kind: "cliff-edge",
          order: { subtotal: 89, currency: "INR" },
          message: "not for export",
          choices: ["private"],
        },
        tStart: 1000,
        handoffDecision: "cancelled",
      },
      { action: { op: "handoff", kind: "cliff-edge" }, handoffDecision: "done" },
      { action: { op: "handoff" }, disposition: "completed" },
    ],
  });
  assert.deepEqual(result, [
    { kind: "stop-before-payment", decision: "cancelled", at: 1000 },
    { kind: "stop-before-write", decision: "handed-back" },
    { kind: "checkpoint", decision: "unknown" },
  ]);
});

test("records only a completed, nonloading page observation, not a claimed result or a click", () => {
  const result = { kind: "semantic", source: "website" };
  const step = { action: { op: "observe" }, disposition: "completed", result };
  assert.equal(observedPageReadOf({ steps: [step] }), true);
  for (const envelope of [
    { value: { steps: [step] } },
    { steps: [{ ...step, action: { op: "click" } }] },
    { steps: [{ ...step, disposition: "failed" }] },
    { steps: [{ ...step, result: { ...result, loading: true } }] },
    { steps: [{ ...step, internal: true }] },
  ])
    assert.equal(observedPageReadOf(envelope), false);
});
