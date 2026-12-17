import assert from "node:assert/strict";
import test from "node:test";
import { browserActionReceiptApi } from "../dist/code-api-action-receipt.js";
import { browserControlsApi } from "../dist/code-api-controls.js";

function harness(facts, input = { effect: "unverifiable" }) {
  const events = [];
  const loc = {
    click: async () => {
      events.push("click");
      return input;
    },
    fill: async () => {
      events.push("fill");
      return input;
    },
    press: async () => {
      events.push("press");
      return input;
    },
    getByRole: () => loc,
  };
  const page = {
    locator: () => loc,
    peek: async (fn) => {
      events.push(fn.name === "__actionModal" ? "scope" : "check");
      return facts.shift();
    },
    snapshot: async (opts) => {
      assert.deepEqual(opts, { delta: true, pin: true, budget: 1000 });
      events.push("snapshot");
      return { view: "new text", documentEpoch: 5 };
    },
  };
  const run = new Function(
    "browser",
    "__pressKeys",
    "__sleep",
    browserActionReceiptApi + "\nreturn __actionReceipt;",
  )({ page: () => page }, ["Enter"], async () => {});
  return { run, events };
}
const click = { kind: "click", target: "#save" };
const expect = { kind: "text", selector: "#status", contains: "Saved" };
test("checks before the click and verifies a new result; evidence remains separate", async () => {
  const { run, events } = harness([false, true]);
  const result = await run({}, click, { expect });
  assert.deepEqual(events, ["check", "click", "check", "snapshot"]);
  assert.equal(result.effect, "unverifiable");
  assert.equal(result.verification, "satisfied");
  assert.equal(result.delta, "new text");
});
test("preexisting result is not attributed to the input; fast path skips the snapshot", async () => {
  const { run, events } = harness([true], { effect: "confirmed" });
  const result = await run({}, click, { expect, observe: false });
  assert.deepEqual(events, ["check", "click"]);
  assert.equal(result.verification, "preexisting");
  assert.match(result.next, /before retrying/);
});
test("ambiguous dialog and invalid checks refuse before input", async () => {
  const { run, events } = harness([{ count: 2 }]);
  await assert.rejects(
    () =>
      run(
        {},
        { kind: "click", target: { role: "button", name: "Save" } },
        { scope: "activeDialog" },
      ),
    /AMBIGUOUS_DIALOG/,
  );
  await assert.rejects(
    () => run({}, click, { expect: { kind: "text", contains: "Saved" } }),
    /INVALID_INPUT/,
  );
  assert.deepEqual(events, ["scope"]);
});
test("batch validates chip and phase shapes before any action", () => {
  const parse = new Function(browserControlsApi + "\nreturn __batchStep;")();
  assert.throws(
    () => parse({ action: "click", target: "#save", after: {} }, 0),
    /after needs target or url/,
  );
  assert.throws(() => parse({ action: "chip", target: "#tag", value: "test" }, 0), /chipSelector/);
  const step = parse(
    {
      action: "chip",
      target: "#tag",
      value: "test",
      chipSelector: ".chip",
      after: { target: "#status", text: "Done" },
    },
    0,
  );
  assert.deepEqual(step.after.target, { css: "#status" });
});
