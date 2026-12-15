// Retry safety: a cell that fails midway reports whether a click/write already
// reached the page (actions_completed + per-action outcomes), so the agent
// rereads instead of repeating a submit.
import assert from "node:assert/strict";
import test from "node:test";
import {
  actionsCompletedOf,
  browserCodeTraceFields,
  completedActionsOf,
  completedActionsSummary,
  lastStateExcerptOf,
} from "@browserkit/protocol";

const clickPay = {
  index: 0,
  action: {
    op: "click",
    element: { kind: "locator", role: "button", name: "Pay now" },
  },
  disposition: "completed",
  event: { label: 'click button "Pay now"', write: true },
  result: { kind: "action", effect: "confirmed" },
};

test("a click completed before a later assert failure is reported, marked irreversible", () => {
  const steps = [
    clickPay,
    {
      index: 1,
      action: { op: "evaluate", expression: "check thank-you text" },
      disposition: "failed",
      code: "EXPECTATION_FAILED",
    },
  ];
  const done = completedActionsOf(steps);
  assert.equal(actionsCompletedOf(steps), true);
  assert.equal(done.length, 1);
  assert.equal(done[0].op, "click");
  assert.equal(done[0].status, "completed");
  assert.equal(done[0].write, true);
  assert.equal(done[0].irreversible, true);
  assert.match(completedActionsSummary(steps), /actions_completed: true/);
  assert.match(completedActionsSummary(steps), /Pay now/);
  assert.match(completedActionsSummary(steps), /irreversible/);
});

test("a failure before any action reports actions_completed false", () => {
  const steps = [
    {
      index: 0,
      action: {
        op: "click",
        element: { kind: "locator", role: "button", name: "Pay now" },
      },
      disposition: "failed",
      code: "TARGET_NOT_FOUND",
    },
  ];
  assert.deepEqual(completedActionsOf(steps), []);
  assert.equal(actionsCompletedOf(steps), false);
  assert.match(completedActionsSummary(steps), /actions_completed: false/);
});

test("reads and listings never count, and a sent-but-failed write is uncertain", () => {
  const steps = [
    {
      index: 0,
      action: { op: "observe", kind: "semantic" },
      disposition: "completed",
      result: { kind: "semantic" },
    },
    {
      index: 1,
      action: {
        op: "fill",
        value: "a@b.c",
        element: { kind: "query", by: "label", value: "Email" },
      },
      disposition: "failed",
      effect: "unverifiable",
      evidence: "TIMEOUT; the input may have landed",
    },
  ];
  const done = completedActionsOf(steps);
  assert.equal(done.length, 1);
  assert.equal(done[0].op, "fill");
  assert.equal(done[0].status, "failed");
  assert.equal(done[0].uncertain, true);
  assert.equal(actionsCompletedOf(steps), true);
});

test("a refused write (effect refused) does not count as completed", () => {
  const steps = [
    {
      index: 0,
      action: { op: "click", element: { kind: "backend", backendNodeId: 9 } },
      disposition: "failed",
      effect: "refused",
      evidence: "TARGET_BLOCKED",
    },
  ];
  assert.deepEqual(completedActionsOf(steps), []);
});

test("browserCodeTraceFields derives tabId, origin+path and actionsCompleted from the envelope", () => {
  const traced = browserCodeTraceFields({
    steps: [
      {
        action: { op: "openTab", url: "https://x.test/home?token=SUPERSECRET#frag" },
        disposition: "completed",
        result: { kind: "tab" },
      },
      {
        action: { op: "click", target: { tabId: 42 } },
        disposition: "completed",
        result: { kind: "semantic", url: "https://x.test/home?token=SUPERSECRET" },
      },
    ],
    opened: [{ tabId: 7 }],
  });
  assert.deepEqual(traced, {
    tabId: 42,
    url: "https://x.test/home",
    actionsCompleted: true,
  });
  assert.equal(JSON.stringify(traced).includes("SUPERSECRET"), false);
  // Opened-tab fallback when no step names a target; explicit envelope booleans win.
  assert.deepEqual(
    browserCodeTraceFields({
      opened: [{ tabId: 7 }, { tabId: 8 }],
      actions_completed: false,
      steps: [],
    }),
    { tabId: 8, actionsCompleted: false },
  );
  assert.deepEqual(browserCodeTraceFields({ value: { tabId: 1, url: "https://x.test/" } }), {});
  assert.deepEqual(browserCodeTraceFields("nope"), {});
});

test("a timeout excerpt is the last semantic state, capped, headed by its URL", () => {
  const steps = [
    {
      index: 0,
      action: { op: "observe", kind: "semantic" },
      disposition: "completed",
      result: { kind: "semantic", url: "https://shop.test/cart", view: "old view" },
    },
    {
      index: 1,
      action: { op: "observe", kind: "semantic" },
      disposition: "completed",
      result: {
        kind: "semantic",
        url: "https://shop.test/checkout",
        view: `total $42\n${"x".repeat(5000)}`,
      },
    },
  ];
  const excerpt = lastStateExcerptOf(steps, 200);
  assert.match(excerpt, /^\[last state\] https:\/\/shop\.test\/checkout/);
  assert.match(excerpt, /total \$42/);
  assert.match(excerpt, /truncated/);
  assert.ok(excerpt.length < 400);
  assert.equal(
    lastStateExcerptOf([{ action: { op: "click" }, disposition: "completed" }]),
    undefined,
  );
});
