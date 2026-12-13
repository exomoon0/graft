// A question that outlives the run's minute budget can never be answered by the time the run is
// killed: the answer is empty and the task is lost. The wait is capped so the run still answers.
import assert from "node:assert/strict";
import test from "node:test";
import { askUser, askWaitMs } from "../dist/ask-user-tool.js";
import { watchBudget } from "../dist/run-budget.js";

function fakeSession() {
  return {
    subscribe: () => () => undefined,
    steer() {},
    abort() {},
    getActiveToolNames: () => [],
    setActiveToolsByName() {},
    agent: {},
  };
}

test("a question waits the full fifteen minutes when the run has no budget", () => {
  assert.equal(askWaitMs("chat-unbudgeted"), 15 * 60_000);
});

test("a question stops before the minute budget so the run can still answer", () => {
  let now = 0;
  watchBudget(fakeSession(), { maxMinutes: 1 }, "chat-budgeted", () => now);
  // 45s are held back for the answer.
  assert.equal(askWaitMs("chat-budgeted"), 15_000);
  now = 58_000;
  assert.equal(askWaitMs("chat-budgeted"), 1_000, "never below the one-second minimum");
});

test("ask_user passes the capped wait to the dialog", async () => {
  const seen = [];
  const ui = {
    confirm: async (_title, _message, options) => (seen.push(options?.timeout), true),
    select: async () => undefined,
    input: async () => undefined,
  };
  const answer = await askUser(ui, { question: "Continue?" }, undefined, 1234);
  assert.deepEqual(answer, { answer: true });
  assert.deepEqual(seen, [1234]);
});
