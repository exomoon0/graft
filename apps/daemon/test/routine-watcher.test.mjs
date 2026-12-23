import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers";
import { RoutineScheduler } from "../dist/routine-scheduler.js";

// One due run of a watcher routine against a fake browser that answers its check.
async function runWatcher(checkResult, options = {}) {
  const run = {
    runId: "run-watch",
    routineId: "routine-watch",
    chatId: "chat-watch",
    scheduledSlot: "2030-01-01T00:00:00.000Z",
    state: "due",
  };
  const routine = {
    routineId: run.routineId,
    chatId: run.chatId,
    title: "Flight price",
    instruction: "Tell me the price dropped.",
    check:
      options.check ?? "const p = await browser.openTab(url); 380 < 400 ? {price: 380} : false",
    listen: options.listen ?? null,
    sites: [],
    enabled: true,
    deletedAt: null,
    requiredBrowserInstanceId: null,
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
  const closed = [];
  if (options.sites) routine.sites = options.sites;
  const browser = {
    isInstanceAvailable: () => true,
    browserForChat: () => undefined,
    pinChat: () => undefined,
    closeChatTabs: (chatId) => closed.push(chatId),
    execute: async (chatId, toolCallId, raw) => {
      checks.push({
        chatId,
        toolCallId,
        code: raw.codeCell.code,
        timeoutMs: raw.codeCell.timeoutMs,
      });
      if (options.throws) throw new Error(options.throws);
      return JSON.stringify(checkResult);
    },
  };
  const fired = [];
  const alerts = [];
  const scheduler = new RoutineScheduler(store, browser);
  if (options.rateLimiter) scheduler.useOriginRateLimiter(options.rateLimiter);
  scheduler.onFired = (_routine, value) => fired.push(value);
  scheduler.onAlert = (chatId, title, message) => alerts.push({ chatId, title, message });
  try {
    // start() reports ready before the tick finishes, so a fast check is seen on the next turn.
    await scheduler.start();
    await new Promise((done) => setImmediate(done));
  } finally {
    scheduler.close();
  }
  return { updates, checks, fired, alerts, routine, closed };
}

test("a watcher whose check is falsy is skipped without firing", async () => {
  const { updates, checks, fired } = await runWatcher({ value: false, output: "" });
  assert.equal(checks.length, 1);
  assert.match(
    checks[0].chatId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.notEqual(checks[0].chatId, "chat-watch", "checks run in their own realm");
  assert.equal(fired.length, 0);
  assert.equal(updates.at(-1).state, "skipped");
});

test("a failing check is recorded as failed, not run", async () => {
  const { updates, fired } = await runWatcher({ error: "BROWSER_OFFLINE" });
  assert.equal(fired.length, 0);
  assert.equal(updates.at(-1).state, "failed");
  assert.match(updates.at(-1).lastError, /CHECK_FAILED: BROWSER_OFFLINE/);
});

test("a truthy check fires the watcher with the value it found and completes the run", async () => {
  const { updates, fired, alerts } = await runWatcher({ value: { price: 380 }, output: "" });
  assert.deepEqual(fired, [{ price: 380 }]);
  assert.deepEqual(alerts, [{ chatId: "chat-watch", title: "Flight price", message: "380" }]);
  assert.equal(updates.at(-1).state, "completed");
  assert.ok(
    updates.at(-1).completedAt,
    "the run completes at the check, with no agent turn after it",
  );
});

test("a skipped run records why it was skipped", async () => {
  const { updates } = await runWatcher({ value: false, output: "" });
  assert.equal(updates.at(-1).state, "skipped");
  assert.match(updates.at(-1).lastError, /^SKIPPED: check returned false/);
});

test("a scheduled browser check gets 120s and its tabs are closed outside the cell", async () => {
  const done = await runWatcher({
    error: "TIMEOUT: browser cell did not finish; partial value returned",
  });
  assert.equal(done.checks[0].timeoutMs, 120_000);
  assert.deepEqual(done.closed, [done.checks[0].chatId], "the timed-out check's tabs are closed");
  assert.equal(done.updates.at(-1).state, "failed");
  const thrown = await runWatcher({}, { throws: "socket closed" });
  assert.deepEqual(thrown.closed, [thrown.checks[0].chatId], "closed even when the cell throws");
});

test("a 'use listen' check with no listen filter runs on its scheduled slot", async () => {
  const { updates, checks } = await runWatcher(
    { value: false, output: "" },
    { check: '"use listen";\nreturn false;' },
  );
  assert.equal(checks.length, 1, "the slot runs the check instead of skipping it");
  assert.equal(updates.at(-1).state, "skipped");
  assert.doesNotMatch(updates.at(-1).lastError, /listening routine/);
});

test("a live routine with nothing heard still runs its check on the slot as the fallback", async () => {
  const { updates, checks } = await runWatcher(
    { value: false, output: "" },
    { check: "return false;", listen: { url: "/restock/" } },
  );
  const scheduled = checks.filter((check) => !check.code.includes("__uxLiveTabs"));
  assert.equal(scheduled.length, 1, "the slot runs the plain check");
  assert.equal(updates.at(-1).state, "skipped");
  assert.doesNotMatch(updates.at(-1).lastError, /listening routine/);
});

test("a live response check with nothing heard skips its slot; the listener waits for it", async () => {
  const { updates, checks } = await runWatcher(
    { value: false, output: "" },
    { check: '"use listen";\nreturn false;', listen: { url: "/restock/" } },
  );
  const scheduled = checks.filter((check) => !check.code.includes("__uxLiveTabs"));
  assert.equal(scheduled.length, 0, "the listener, not the slot, runs a listening check");
  assert.equal(updates.at(-1).state, "skipped");
  assert.match(updates.at(-1).lastError, /listening routine: nothing heard/);
});

test("a one-site check starts with its site as the default for site.run", async () => {
  const { checks } = await runWatcher({ value: false }, { sites: ["https://www.reddit.com/r/x"] });
  assert.match(checks[0].code, /^globalThis\.__graftDefaultSite = "reddit\.com";\n/);
  const many = await runWatcher({ value: false }, { sites: ["a.com", "b.com"] });
  assert.doesNotMatch(many.checks[0].code, /__graftDefaultSite/);
});

test("a watcher acquires and records its site origin through the shared limiter", async () => {
  const calls = [];
  const limiter = {
    acquire: async (url) => {
      calls.push(["acquire", url]);
      return { origin: url, loopback: false, waitedMs: 0, allowedAt: 0 };
    },
    recordResponse: (url, status) => {
      calls.push(["record", url, status]);
      return {};
    },
  };
  await runWatcher(
    { value: { price: 1 }, output: "" },
    { sites: ["https://www.reddit.com/r/x"], rateLimiter: limiter },
  );
  assert.deepEqual(calls[0], ["acquire", "https://www.reddit.com/r/x"]);
  assert.deepEqual(calls[1], ["record", "https://www.reddit.com/r/x", 200]);
  calls.length = 0;
  await runWatcher(
    { error: "RATE_LIMITED: slow down" },
    { sites: ["https://www.reddit.com/r/x"], rateLimiter: limiter },
  );
  assert.deepEqual(calls[1], ["record", "https://www.reddit.com/r/x", 429]);
});

test("explicit negative flags override a truthy value without alerting", async () => {
  for (const value of [
    { fired: false, summary: "unknown" },
    { met: false, fired: true },
  ]) {
    const result = await runWatcher({ value });
    assert.deepEqual(result.alerts, []);
    assert.deepEqual(result.fired, []);
    assert.equal(result.updates.at(-1).state, "skipped");
  }
  assert.equal((await runWatcher({ value: { met: 0 } })).fired.length, 1);
});
