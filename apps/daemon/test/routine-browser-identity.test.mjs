// Scheduled watchers run scoped to their pinned browser identity: a routine created with an
// explicit browser carries that profile's instance id, and when that profile disconnects the
// due run is recorded unavailable without executing its check in any other Chrome. Pure node:
// fake store and browser, mirroring routine-watcher.test.mjs.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import test from "node:test";
import { RoutineScheduler } from "../dist/routine-scheduler.js";

const INSTANCE_A = "11111111-aaaa-4111-8111-111111111111";
const INSTANCE_B = "22222222-bbbb-4222-8222-222222222222";

async function runPinnedWatcher({ available }) {
  const run = {
    runId: "run-pinned",
    routineId: "routine-pinned",
    chatId: "chat-pinned",
    scheduledSlot: "2030-01-01T00:00:00.000Z",
    state: "due",
  };
  const routine = {
    routineId: run.routineId,
    chatId: run.chatId,
    title: "Watch orders",
    instruction: "Tell me when the order ships.",
    check: "return { shipped: true }",
    listen: null,
    sites: [],
    enabled: true,
    deletedAt: null,
    requiredBrowserInstanceId: INSTANCE_B,
  };
  const updates = [];
  const store = {
    listOpenRoutineRuns: () => [],
    listDueRoutines: () => [],
    listDueRoutineRuns: () => (updates.length ? [] : [run]),
    getRoutine: () => routine,
    listRoutines: () => [routine],
    updateRoutineRun: (_runId, patch) => updates.push(patch),
  };
  const checks = [];
  const pins = [];
  const browser = {
    isInstanceAvailable: (id) => available.includes(id),
    browserForChat: () => undefined,
    pinChat: (chatId, instanceId) => pins.push({ chatId, instanceId }),
    closeChatTabs: () => undefined,
    execute: async (chatId, toolCallId, raw) => {
      checks.push({ chatId, code: raw.codeCell.code });
      return JSON.stringify({ value: { shipped: true }, output: "" });
    },
  };
  const scheduler = new RoutineScheduler(store, browser);
  try {
    await scheduler.start();
    await new Promise((done) => setImmediate(done));
    // start() ticks in the background; give its dispatch a second turn to settle.
    await new Promise((done) => setImmediate(done));
  } finally {
    scheduler.close();
  }
  return { updates, checks, pins };
}

test("a watcher pinned to a connected profile runs its check in that profile only", async () => {
  const { checks, pins } = await runPinnedWatcher({ available: [INSTANCE_A, INSTANCE_B] });
  assert.equal(checks.length, 1, "the check ran once");
  assert.ok(
    pins.some((pin) => pin.instanceId === INSTANCE_B),
    "the check realm is pinned to profile-b's instance",
  );
  assert.ok(
    pins.every((pin) => pin.instanceId !== INSTANCE_A),
    "never pinned to profile-a",
  );
});

test("a watcher whose pinned profile disconnected is unavailable and never executes elsewhere", async () => {
  const { updates, checks } = await runPinnedWatcher({ available: [INSTANCE_A] });
  assert.equal(checks.length, 0, "the check never ran in another profile");
  assert.equal(updates.at(-1).state, "unavailable");
  assert.match(updates.at(-1).lastError, /REQUIRED_BROWSER_INSTANCE_UNAVAILABLE/);
});
