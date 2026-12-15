// Retry safety: a cell that fails midway reports whether a click/write already
// reached the page (actions_completed + per-action outcomes), so the agent
// rereads instead of repeating a submit.
import assert from "node:assert/strict";
import test from "node:test";
import {
  actionsCompletedOf,
  browserCodeActionsOf,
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

test("browserCodeActionsOf derives recorder metadata and drops every secret-shaped field", () => {
  const actions = browserCodeActionsOf({
    steps: [
      {
        action: { op: "navigate", url: "https://shop.test/pay?token=SUPERSECRET#frag" },
        disposition: "completed",
        tStart: 1000,
        tEnd: 1100,
        tabId: 7,
        result: { kind: "tab", url: "https://shop.test/pay?token=SUPERSECRET" },
      },
      {
        action: {
          op: "click",
          element: { kind: "locator", role: "button", name: "Pay now" },
          target: { tabId: 7 },
        },
        disposition: "completed",
        tStart: 1200,
        tEnd: 1250,
        tabId: 7,
        box: { x: 10, y: 20, width: 30, height: 40 },
        event: {
          label: 'click button "Pay now"',
          target: { role: "button", name: "Pay now" },
        },
        result: { kind: "action", effect: "confirmed" },
      },
      {
        action: { op: "fill", text: "hunter2-password", value: "hunter2-password" },
        disposition: "completed",
        tStart: 1300,
        tEnd: 1310,
        tabId: 7,
        point: { x: 1, y: 2 },
        event: {
          label: 'fill "Password" (sensitive)',
          sensitive: true,
          target: { role: "textbox", name: "Password" },
        },
        result: { kind: "action", effect: "confirmed" },
      },
      {
        action: { op: "press", key: "hunter2-typed-chars" },
        disposition: "completed",
        tStart: 1400,
        tabId: 7,
        result: { kind: "action" },
      },
      {
        action: { op: "press", key: "Enter" },
        disposition: "completed",
        tStart: 1500,
        tabId: 7,
        result: { kind: "action" },
      },
      {
        action: { op: "click" },
        disposition: "failed",
        tStart: 1600,
        tabId: 7,
      },
      {
        action: { op: "scroll" },
        disposition: "completed",
        tStart: 1700,
        tEnd: 1710,
        tabId: 7,
        scroll: { direction: "down", amount: 300, before: 0, after: 300 },
        internal: false,
      },
      {
        action: { op: "observe" },
        disposition: "completed",
        tStart: 1800,
        tabId: 7,
      },
    ],
  });
  assert.deepEqual(
    actions.map((a) => a.op),
    ["navigate", "click", "fill", "press", "press", "scroll"],
  );
  assert.equal(actions[0].url, "https://shop.test/pay");
  assert.equal(actions[0].tStart, 1000);
  assert.deepEqual(actions[1].box, { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(actions[1].point, { x: 25, y: 40 });
  assert.equal(actions[1].name, "Pay now");
  assert.equal(actions[1].role, "button");
  // Sensitive fill: no label, role or name ride along; the typed value never appears.
  assert.equal(actions[2].label, undefined);
  assert.equal(actions[2].name, undefined);
  assert.deepEqual(actions[5].scroll, { direction: "down", amount: 300, before: 0, after: 300 });
  const json = JSON.stringify(actions);
  for (const secret of ["SUPERSECRET", "hunter2-password", "hunter2-typed-chars", "#frag"])
    assert.equal(json.includes(secret), false, `leaked ${secret}`);
});
