// In-cell micro-recovery: one stale-node retry on click/fill, page.try for optional steps,
// and completedSteps on the failure fields. Runs the real code-api-target fragment in a vm
// context with fake page/CDP steps — no browser is launched.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { completedStepsOf, completedStepsSummary } from "@browserkit/protocol";
import { browserTargetApi } from "../dist/code-api-target.js";
import { retrySafetyFields } from "../dist/code-runtime-progress.js";

/** A realm with fake steps: the first observation's node (id 101) is stale, the refreshed
 *  observation's node (102) clicks through. `failWith` makes every step throw that error. */
function harness({ failWith = null } = {}) {
  const states = new Map();
  const calls = [];
  let generation = 0;
  const key = (target) => JSON.stringify(target);
  const ctx = {
    __states: states,
    __key: key,
    __sleep: async () => {},
    __wire: (element) => element,
    __pointerFields: () => ({}),
    __stepTimeout: () => undefined,
    __locatorFor: () => null,
    __locator: () => ({
      click: async () => ({ kind: "locator" }),
      fill: async () => ({ kind: "locator" }),
    }),
    __element: (target, ref) => {
      const state = states.get(key(target));
      const node = state?.nodes.find(
        (n) => String(n.ref) === String(ref) || String(n.backendNodeId) === String(ref),
      );
      if (!node) throw new Error("STALE_REF: id absent from the latest state; observe again");
      return { kind: "backend", backendNodeId: node.backendNodeId };
    },
    __step: async (step) => {
      calls.push(step);
      if (failWith) throw new Error(failWith);
      if (step.element?.backendNodeId === 101) throw new Error("STALE_REF");
      return { kind: "action", effect: "confirmed" };
    },
    bu: {
      state: async (options) => {
        generation += 1;
        states.set(key(options.target), {
          nodes: [{ backendNodeId: 100 + generation, ref: "e5", role: "button", name: "Save" }],
          documentEpoch: generation,
        });
        return "";
      },
    },
    browser: {},
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(browserTargetApi, ctx);
  const actions = vm.runInContext("__targetActions({tabId: 1}, {})", ctx);
  return { actions, calls };
}

test("a stale click is retried once against the refreshed node", async () => {
  const { actions, calls } = harness();
  const result = await actions.click("Save");
  assert.equal(result.kind, "action");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].element.backendNodeId, 101);
  // The retry re-resolves against a refreshed observation, so the node id moved on.
  assert.notEqual(calls[1].element.backendNodeId, 101);
});

test("a stale fill is retried the same way", async () => {
  const { actions, calls } = harness();
  await actions.fill("Save", "hello");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].op, "fill");
  assert.equal(calls[1].value, "hello");
});

test("a non-stale failure is not retried", async () => {
  const { actions, calls } = harness({ failWith: "TARGET_NOT_FOUND: nothing like Save" });
  await assert.rejects(actions.click("Save"), /TARGET_NOT_FOUND/);
  assert.equal(calls.length, 1);
});

test("page.try passes success through and swallows failure into the fallback", async () => {
  const { actions } = harness();
  assert.equal(await actions.try(async () => 42, "fallback"), 42);
  assert.equal(
    await actions.try(async () => {
      throw new Error("no cookie banner");
    }, "fallback"),
    "fallback",
  );
  assert.equal(
    await actions.try(
      async () => {
        throw new Error("boom");
      },
      (error) => `caught:${error.message}`,
    ),
    "caught:boom",
  );
});

test("completedSteps counts completed steps and rides the failure fields", () => {
  const steps = [
    {
      action: { op: "click", element: { kind: "locator", role: "button", name: "Pay" } },
      disposition: "completed",
      result: { kind: "action", effect: "confirmed" },
    },
    {
      action: { op: "evaluate", expression: "check" },
      disposition: "failed",
      code: "EXPECTATION_FAILED",
    },
  ];
  assert.equal(completedStepsOf(steps), 1);
  assert.equal(completedStepsSummary(steps), "completed_steps: 1");
  assert.equal(completedStepsSummary([]), "completed_steps: 0");
  const fields = retrySafetyFields(steps, true);
  assert.equal(fields.actions_completed, true);
  assert.equal(fields.completedSteps, 1);
  assert.deepEqual(retrySafetyFields([], false), {});
});
