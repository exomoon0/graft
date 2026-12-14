import assert from "node:assert/strict";
import test from "node:test";
import { RoutineScheduler } from "../dist/routine-scheduler.js";

test("a required browser instance is checked before a routine runs its check", async () => {
  const run = {
    runId: "run-smoke",
    routineId: "routine-smoke",
    chatId: "chat-smoke",
    scheduledSlot: "2030-01-01T00:00:00.000Z",
    state: "due",
  };
  const routine = {
    routineId: run.routineId,
    chatId: run.chatId,
    enabled: true,
    deletedAt: null,
    requiredBrowserInstanceId: "browser-instance-smoke",
    sites: [],
    check: "return true",
  };
  let update;
  const store = {
    listOpenRoutineRuns: () => [],
    listDueRoutines: () => [],
    listDueRoutineRuns: () => [run],
    getRoutine: () => routine,
    listRoutines: () => [routine],
    updateRoutineRun: (_runId, patch) => {
      update = patch;
    },
  };
  let executed = false;
  const browser = {
    isInstanceAvailable: () => false,
    execute: async () => {
      executed = true;
      return "{}";
    },
  };
  const scheduler = new RoutineScheduler(store, browser);
  try {
    await scheduler.start();
  } finally {
    scheduler.close();
  }
  assert.equal(executed, false, "no check runs without its browser");
  assert.equal(update.state, "unavailable");
  assert.equal(update.lastError, "REQUIRED_BROWSER_INSTANCE_UNAVAILABLE");
});

test("a routine with no check has no agent runtime to run it", async () => {
  const run = {
    runId: "run-plain",
    routineId: "routine-plain",
    chatId: "chat-plain",
    scheduledSlot: "2030-01-01T00:00:00.000Z",
    state: "due",
  };
  const routine = {
    routineId: run.routineId,
    chatId: run.chatId,
    enabled: true,
    deletedAt: null,
    requiredBrowserInstanceId: null,
    sites: [],
    check: null,
    checkShell: null,
  };
  let update;
  const store = {
    listOpenRoutineRuns: () => [],
    listDueRoutines: () => [],
    listDueRoutineRuns: () => [run],
    getRoutine: () => routine,
    listRoutines: () => [routine],
    updateRoutineRun: (_runId, patch) => {
      update = patch;
    },
  };
  const scheduler = new RoutineScheduler(store, { isInstanceAvailable: () => true });
  try {
    await scheduler.start();
    // tick is fire-and-forget from start(); give the due run its turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    scheduler.close();
  }
  assert.equal(update.state, "unavailable");
  assert.equal(update.lastError, "ROUTINE_NO_AGENT_RUNTIME");
});
