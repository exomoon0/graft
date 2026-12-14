// Daemon-loss alerting: the backoff schedule and its jitter bounds, the no-alert-then-alert
// threshold, the exact badge and tooltip calls, blip recovery with no badge ever shown, the
// persisted state surviving a worker wake, and the immediate retry behind a toolbar click.
// Everything runs against injected fakes - a captured chrome.action, a Map-backed session
// store and manual timers - because badge state has no getter API to read back from a page.
import assert from "node:assert/strict";
import test from "node:test";

const {
  CONNECTED_TOOLTIP,
  DISCONNECT_ALERT_AFTER_ATTEMPTS,
  DISCONNECT_BADGE_COLOR,
  DISCONNECT_BADGE_TEXT,
  DISCONNECT_STATE_KEY,
  DISCONNECT_TITLE,
  RECONNECT_CAP_MS,
  RECONNECT_MAX_ATTEMPTS,
  backoffDelayMs,
  createDisconnectAlertController,
  createReconnectScheduler,
  initialDisconnectState,
  preJitterDelayMs,
  sanitizeDisconnectState,
  shouldAlert,
  stateAfterFailure,
} = await import("../dist/disconnect-alert.js");

const WAKE_ALARM = "test-wake-alarm";

/** Await every queued microtask so fire-and-forget effects (badge calls, persists) land. */
async function flush(turns = 30) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

/** Captured chrome.action calls, in order, as [method, details] pairs. */
function fakeAction() {
  const calls = [];
  return {
    calls,
    setBadgeText: async (details) => {
      calls.push(["setBadgeText", details]);
    },
    setBadgeBackgroundColor: async (details) => {
      calls.push(["setBadgeBackgroundColor", details]);
    },
    setTitle: async (details) => {
      calls.push(["setTitle", details]);
    },
  };
}

/** Map-backed session storage with the chrome shape: get(key) -> { [key]: value }. */
function fakeStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    values: map,
    get: async (key) => (map.has(key) ? { [key]: structuredClone(map.get(key)) } : {}),
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) map.set(key, structuredClone(value));
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
}

function fakeController(overrides = {}) {
  const action = fakeAction();
  const storage = fakeStorage();
  let nowMs = 1_000;
  const controller = createDisconnectAlertController({
    action,
    storage,
    now: () => nowMs,
    random: () => 0.5,
    ...overrides,
  });
  return {
    action,
    storage,
    controller,
    advance: (ms) => {
      nowMs += ms;
    },
  };
}

/** Scheduler on manual timers: nothing fires until the test fires it, so sequences are exact. */
function fakeScheduler(overrides = {}) {
  const action = fakeAction();
  const storage = fakeStorage();
  const controller = createDisconnectAlertController({
    action,
    storage,
    now: () => 5_000,
    random: () => 0.5,
  });
  const timers = [];
  const clearedTimers = [];
  const alarmsCreated = [];
  const alarmsCleared = [];
  let nextHandle = 1;
  const scheduler = createReconnectScheduler({
    controller,
    wakeAlarmName: WAKE_ALARM,
    alarms: {
      create: async (name, info) => {
        alarmsCreated.push({ name, when: info.when });
      },
      clear: async (name) => {
        alarmsCleared.push(name);
      },
    },
    now: () => 5_000,
    setTimer: (callback, delayMs) => {
      const handle = nextHandle++;
      timers.push({ handle, callback, delayMs });
      return handle;
    },
    clearTimer: (handle) => {
      clearedTimers.push(handle);
      const index = timers.findIndex((entry) => entry.handle === handle);
      if (index >= 0) timers.splice(index, 1);
    },
    log: () => undefined,
    ...overrides,
  });
  const fireNextTimer = async () => {
    const entry = timers.shift();
    assert.ok(entry, "a retry timer is pending");
    entry.callback();
    await flush();
  };
  return {
    action,
    storage,
    controller,
    scheduler,
    timers,
    clearedTimers,
    alarmsCreated,
    alarmsCleared,
    fireNextTimer,
  };
}

const connectFail = async () => {
  throw new Error("daemon unreachable");
};
const connectOk = async () => "connection";

test("backoff schedule doubles from the base to the cap before jitter", () => {
  const schedule = Array.from({ length: 9 }, (_, attempt) => preJitterDelayMs(attempt));
  assert.deepEqual(schedule, [250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(preJitterDelayMs(40), RECONNECT_CAP_MS);
  assert.equal(preJitterDelayMs(-3), 250);
  assert.equal(preJitterDelayMs(Number.NaN), 250);
});

test("jitter keeps every wait inside the +/-20% band, edges included", () => {
  assert.equal(
    backoffDelayMs(0, () => 0.5),
    250,
  );
  assert.equal(
    backoffDelayMs(0, () => 0),
    200,
  );
  assert.equal(
    backoffDelayMs(0, () => 1),
    300,
  );
  assert.equal(
    backoffDelayMs(20, () => 0),
    24_000,
  );
  assert.equal(
    backoffDelayMs(20, () => 1),
    36_000,
  );
  for (let attempt = 0; attempt <= 12; attempt += 1) {
    const pre = preJitterDelayMs(attempt);
    for (const roll of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.999]) {
      const delay = backoffDelayMs(attempt, () => roll);
      assert.ok(delay >= pre * 0.8 - 1, `attempt ${attempt} roll ${roll}: ${delay} below band`);
      assert.ok(delay <= pre * 1.2 + 1, `attempt ${attempt} roll ${roll}: ${delay} above band`);
    }
  }
});

test("threshold rule: failures 1-3 stay silent, failure 4 raises the alert exactly once", () => {
  let state = initialDisconnectState();
  const outcomes = [];
  for (let i = 0; i < 6; i += 1) {
    const outcome = stateAfterFailure(state, 1_000 + i, () => 0.5);
    outcomes.push(outcome);
    state = outcome.state;
  }
  assert.deepEqual(
    outcomes.map((o) => [o.state.failures, o.state.alerted, o.alertNow, o.delayMs]),
    [
      [1, false, false, 250],
      [2, false, false, 500],
      [3, false, false, 1000],
      [4, true, true, 2000],
      [5, true, false, 4000],
      [6, true, false, 8000],
    ],
  );
  assert.equal(DISCONNECT_ALERT_AFTER_ATTEMPTS, 4);
  assert.equal(shouldAlert(state), true);
  assert.equal(state.disconnectedSinceMs, 1_000);
  assert.equal(state.phase, "alerted");
});

test("fast loop exhausts past the attempt ceiling and arms no further delay", () => {
  let state = initialDisconnectState();
  let outcome;
  for (let i = 0; i < RECONNECT_MAX_ATTEMPTS + 2; i += 1) {
    outcome = stateAfterFailure(state, 2_000, () => 0.5);
    state = outcome.state;
  }
  assert.equal(state.failures, RECONNECT_MAX_ATTEMPTS + 2);
  assert.equal(state.exhausted, true);
  assert.equal(outcome.delayMs, null);
  assert.equal(state.lastDelayMs, null);
});

test("badge and tooltip are set on the threshold transition and cleared on reconnect", async () => {
  const { action, controller } = fakeController();
  controller.recordFailure();
  controller.recordFailure();
  controller.recordFailure();
  await controller.whenIdle();
  assert.deepEqual(action.calls, [], "no badge calls during the first three failures");

  const fourth = controller.recordFailure();
  assert.equal(fourth.alertNow, true);
  await controller.whenIdle();
  assert.deepEqual(action.calls, [
    ["setBadgeBackgroundColor", { color: DISCONNECT_BADGE_COLOR }],
    ["setBadgeText", { text: DISCONNECT_BADGE_TEXT }],
    ["setTitle", { title: DISCONNECT_TITLE }],
  ]);
  assert.equal(DISCONNECT_BADGE_TEXT, "!");
  assert.equal(DISCONNECT_BADGE_COLOR, "#D92D20");
  assert.equal(
    DISCONNECT_TITLE,
    "Graft daemon disconnected - click to reconnect or reload in chrome://extensions",
  );

  controller.recordFailure();
  await controller.whenIdle();
  assert.equal(action.calls.length, 3, "a fifth failure does not re-set the badge");

  controller.recordConnected();
  await controller.whenIdle();
  assert.deepEqual(action.calls.slice(3), [
    ["setBadgeText", { text: "" }],
    ["setTitle", { title: CONNECTED_TOOLTIP }],
  ]);
  assert.deepEqual(controller.snapshot(), initialDisconnectState());
});

test("a blip that recovers inside the threshold never shows the badge", async () => {
  const { action, controller } = fakeController();
  controller.recordFailure();
  controller.recordFailure();
  controller.recordConnected();
  await controller.whenIdle();
  assert.ok(action.calls.every(([, details]) => details.text !== DISCONNECT_BADGE_TEXT));
  assert.ok(action.calls.every(([, details]) => details.title !== DISCONNECT_TITLE));
  assert.ok(action.calls.every(([, details]) => details.color !== DISCONNECT_BADGE_COLOR));
  assert.equal(controller.snapshot().phase, "connected");
});

test("malformed persisted state reads as a fresh connected state", () => {
  for (const junk of [undefined, null, 42, "nope", [], { failures: "four" }, { failures: -1 }]) {
    assert.deepEqual(sanitizeDisconnectState(junk), initialDisconnectState());
  }
  const restored = sanitizeDisconnectState({ failures: 3, disconnectedSinceMs: 123 });
  assert.equal(restored.failures, 3);
  assert.equal(restored.alerted, false);
  assert.equal(restored.phase, "reconnecting");
});

test("worker wake restores the outage count and re-asserts the badge", async () => {
  const storage = fakeStorage();
  const firstAction = fakeAction();
  const first = createDisconnectAlertController({
    action: firstAction,
    storage,
    now: () => 1_000,
    random: () => 0.5,
  });
  for (let i = 0; i < 4; i += 1) first.recordFailure();
  await first.whenIdle();
  const persisted = storage.values.get(DISCONNECT_STATE_KEY);
  assert.equal(persisted.failures, 4);
  assert.equal(persisted.alerted, true);

  // A fresh controller is a fresh worker incarnation: same storage, no memory of the outage.
  const secondAction = fakeAction();
  const second = createDisconnectAlertController({
    action: secondAction,
    storage,
    now: () => 9_000,
    random: () => 0.5,
  });
  assert.equal(second.snapshot().failures, 0);
  const restored = await second.restore();
  assert.equal(restored.failures, 4, "the count resumes where the sleeping worker left it");
  assert.equal(restored.alerted, true);
  await second.whenIdle();
  assert.deepEqual(secondAction.calls, [
    ["setBadgeBackgroundColor", { color: DISCONNECT_BADGE_COLOR }],
    ["setBadgeText", { text: DISCONNECT_BADGE_TEXT }],
    ["setTitle", { title: DISCONNECT_TITLE }],
  ]);

  const fifth = second.recordFailure();
  assert.equal(fifth.state.failures, 5, "the next failure continues the count, not a restart");
  assert.equal(fifth.alertNow, false);

  second.recordConnected();
  await second.whenIdle();
  const third = createDisconnectAlertController({
    action: fakeAction(),
    storage,
    random: () => 0.5,
  });
  assert.deepEqual(await third.restore(), initialDisconnectState());
});

test("a transition landing during the restore read is not overwritten by stale storage", async () => {
  let release;
  const storage = {
    get: () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            [DISCONNECT_STATE_KEY]: {
              phase: "alerted",
              failures: 9,
              alerted: true,
              exhausted: false,
              disconnectedSinceMs: 1,
              lastDelayMs: 4000,
            },
          });
      }),
    set: async () => undefined,
  };
  const controller = createDisconnectAlertController({
    action: fakeAction(),
    storage,
    now: () => 2_000,
    random: () => 0.5,
  });
  const restoring = controller.restore();
  controller.recordFailure();
  release();
  const snapshot = await restoring;
  assert.equal(snapshot.failures, 1, "the live transition wins over the stale read");
  assert.equal(controller.snapshot().failures, 1);
});

test("scheduler: sustained loss alerts through the timer chain, then a recovery clears it", async () => {
  const ctx = fakeScheduler();
  ctx.scheduler.schedule(connectFail);
  assert.equal(ctx.timers.length, 1);
  assert.equal(ctx.timers[0].delayMs, 250);
  assert.deepEqual(ctx.alarmsCreated.at(-1), { name: WAKE_ALARM, when: 5_000 + 30_000 });

  await ctx.fireNextTimer();
  assert.equal(ctx.timers[0].delayMs, 500);
  await ctx.fireNextTimer();
  assert.equal(ctx.timers[0].delayMs, 1000);
  await ctx.controller.whenIdle();
  assert.deepEqual(ctx.action.calls, [], "still silent after three failures");

  await ctx.fireNextTimer();
  await ctx.controller.whenIdle();
  assert.equal(ctx.scheduler.snapshot().alerted, true);
  assert.deepEqual(
    ctx.action.calls.map(([method]) => method),
    ["setBadgeBackgroundColor", "setBadgeText", "setTitle"],
  );

  const connection = await ctx.scheduler.reconnectNow(connectOk);
  assert.equal(connection, "connection");
  await ctx.controller.whenIdle();
  assert.equal(ctx.timers.length, 0, "the pending retry timer was replaced by the click try");
  assert.ok(ctx.alarmsCleared.includes(WAKE_ALARM));
  assert.deepEqual(ctx.action.calls.slice(3), [
    ["setBadgeText", { text: "" }],
    ["setTitle", { title: CONNECTED_TOOLTIP }],
  ]);
  assert.deepEqual(ctx.scheduler.snapshot(), initialDisconnectState());
});

test("scheduler: a blip recovering on the second retry never alerts", async () => {
  const ctx = fakeScheduler();
  ctx.scheduler.schedule(connectFail);
  await ctx.fireNextTimer();
  await ctx.controller.whenIdle();
  await ctx.scheduler.reconnectNow(connectOk);
  await ctx.controller.whenIdle();
  assert.ok(ctx.action.calls.every(([, details]) => details.text !== DISCONNECT_BADGE_TEXT));
  assert.ok(ctx.action.calls.every(([, details]) => details.title !== DISCONNECT_TITLE));
  assert.equal(ctx.scheduler.snapshot().failures, 0);
});

test("scheduler: past the ceiling no fast timer is armed and only the slow wake remains", async () => {
  const ctx = fakeScheduler();
  for (let i = 0; i < RECONNECT_MAX_ATTEMPTS + 1; i += 1) ctx.scheduler.schedule(connectFail);
  const snapshot = ctx.scheduler.snapshot();
  assert.equal(snapshot.exhausted, true);
  assert.equal(snapshot.lastDelayMs, null);
  assert.equal(ctx.timers.length, 1, "only the first fast timer was ever armed");
  assert.deepEqual(ctx.alarmsCreated.at(-1), { name: WAKE_ALARM, when: 5_000 + 60_000 });

  await ctx.fireNextTimer();
  assert.equal(ctx.timers.length, 0, "the failed try arms no new fast timer once exhausted");
});

test("click path: an immediate try counts as a failure and replaces the pending timer", async () => {
  const ctx = fakeScheduler();
  ctx.scheduler.schedule(connectFail);
  assert.equal(ctx.timers.length, 1);
  const pendingHandle = ctx.timers[0].handle;

  await assert.rejects(() => ctx.scheduler.reconnectNow(connectFail), /daemon unreachable/);
  assert.ok(ctx.clearedTimers.includes(pendingHandle), "the backoff timer was dropped for the try");
  assert.equal(ctx.scheduler.snapshot().failures, 2, "the clicked try is the second failure");
  assert.equal(ctx.timers.length, 1, "a fresh backoff timer follows the failed try");
  assert.equal(ctx.timers[0].delayMs, 500);

  await ctx.scheduler.reconnectNow(connectOk);
  assert.deepEqual(ctx.scheduler.snapshot(), initialDisconnectState());
});

test("reset clears the persisted outage, the badge and the title", async () => {
  const { action, storage, controller } = fakeController();
  for (let i = 0; i < 4; i += 1) controller.recordFailure();
  await controller.whenIdle();
  assert.equal(storage.values.get(DISCONNECT_STATE_KEY).alerted, true);

  controller.reset();
  await controller.whenIdle();
  assert.deepEqual(controller.snapshot(), initialDisconnectState());
  assert.deepEqual(storage.values.get(DISCONNECT_STATE_KEY), initialDisconnectState());
  assert.deepEqual(action.calls.slice(-2), [
    ["setBadgeText", { text: "" }],
    ["setTitle", { title: CONNECTED_TOOLTIP }],
  ]);
});
