import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { OriginRateLimiter } from "@graft/utilities";
import { rateLimitOriginPath } from "../dist/origin-rate-limit.js";
import { nextRoutineOccurrence } from "../dist/routine-schedule.js";
import { RoutineScheduler } from "../dist/routine-scheduler.js";
import { watcherHistoryCall } from "../dist/watcher-history.js";

const URL = "https://fixture.example/check";
const ID = "watch-recovery";
const CHAT = "9e86c127-9c76-4b16-8ba8-a13ded491e77";
const T0 = Date.parse("2030-01-01T00:00:00.000Z");
const schedule = {
  kind: "interval",
  everyMinutes: 1,
  anchorUtc: new Date(T0).toISOString(),
  timeZone: "UTC",
};
const iso = (time) => new Date(time).toISOString();
const slot = (after) => Date.parse(nextRoutineOccurrence(schedule, iso(after), ID));

function seedWatcher(store, data) {
  store.createDraft({
    chatId: CHAT,
    title: "Recovery",
    projectId: null,
    origin: "user",
    pinned: false,
    archived: false,
    workingDirectory: data,
    status: "draft",
    activationId: null,
    piReference: null,
    piMaterialized: false,
    createdAt: iso(T0),
    updatedAt: iso(T0),
  });
  store.createRoutine({
    routineId: ID,
    chatId: CHAT,
    title: "Recovery watcher",
    instruction: "Check stock",
    requiredBrowserInstanceId: "fake-browser",
    check: "return true",
    sites: [URL],
    enabled: true,
    deletedAt: null,
    revision: 1,
    createdAt: iso(T0),
    updatedAt: iso(T0),
    schedule,
    nextDueAt: iso(slot(T0)),
  });
}

function fixture(t) {
  const data = mkdtempSync(join(tmpdir(), "graft-watcher-recovery-"));
  const clock = { now: T0, online: true };
  const calls = [];
  const notifications = [];
  let store;
  let limiter;
  let scheduler;

  const open = () => {
    store = openChatStore(data);
    limiter = new OriginRateLimiter({
      path: rateLimitOriginPath(data),
      clock: () => clock.now,
      minSpacingMs: 0,
      sleep: async () => {
        throw new Error("watcher must not queue a blocked check");
      },
      retentionMs: 10_000,
      maxOrigins: 1,
    });
    scheduler = new RoutineScheduler(
      store,
      {
        isInstanceAvailable: () => clock.online,
        pinChat: () => undefined,
        closeChatTabs: () => undefined,
        execute: async () => {
          calls.push(clock.now);
          return JSON.stringify({ value: "new" });
        },
      },
      () => clock.now,
    );
    scheduler.useOriginRateLimiter(limiter);
    scheduler.onCheck = (routine, check) =>
      store.watcherHistory.recordCheck(routine.routineId, check, {
        ts: clock.now,
        watcherName: routine.title,
        site: routine.sites[0],
      });
    scheduler.onAlert = () => notifications.push("attention");
    scheduler.onFired = () => notifications.push("event");
  };

  const close = () => {
    scheduler.close();
    store.close();
    limiter.close();
  };
  open();
  seedWatcher(store, data);
  t.after(() => {
    close();
    rmSync(data, { recursive: true, force: true });
  });
  return {
    clock,
    calls,
    notifications,
    get limiter() {
      return limiter;
    },
    entries: () => watcherHistoryCall(store, { routineId: ID }).entries,
    runs: () => store.listRoutineRuns(ID, 10),
    start: async () => {
      await scheduler.start();
      await setImmediate();
    },
    wake: async () => {
      scheduler.wake();
      await setImmediate();
    },
    restart: async () => {
      close();
      open();
      await scheduler.start();
      await setImmediate();
    },
  };
}

test("a restarted watcher records each blocked slot and never calls early or catches up", async (t) => {
  const fx = fixture(t);
  const first = slot(T0);
  const second = slot(first);
  const third = slot(second);
  const fourth = slot(third);
  const deadline = third + 30_000;
  fx.limiter.recordResponse(URL, 429, { "retry-after": iso(deadline) });
  // Even stale/cap pruning from traffic on a different origin cannot cancel a server deadline.
  fx.clock.now = third - 1;
  fx.limiter.recordResponse("https://other.example/", 200);
  fx.clock.online = false;
  await fx.restart();
  assert.equal(fx.limiter.blockedUntil(URL), deadline);
  assert.deepEqual(
    fx.entries().map((row) => [row.at, row.outcome]),
    [
      [iso(first), "missed"],
      [iso(second), "missed"],
    ],
  );
  assert.ok(fx.entries().every((row) => row.error.includes("rate-limited until " + iso(deadline))));
  fx.clock.online = true;
  fx.clock.now = third;
  await fx.wake();
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.notifications, []);
  assert.equal(fx.entries().length, 3);
  assert.equal(fx.runs().filter((run) => run.state === "skipped").length, 3);

  fx.clock.now = fourth;
  await fx.wake();
  assert.deepEqual(fx.calls, [fourth], "only the current slot runs, never the three misses");
  assert.deepEqual(fx.notifications, ["attention", "event"]);
  assert.equal(fx.entries().at(-1).outcome, "fired");
  assert.equal(fx.limiter.blockedUntil(URL), 0);
});

test("sleep and offline slots have distinguishable durable reasons", async (t) => {
  const fx = fixture(t);
  const first = slot(T0);
  const second = slot(first);
  const third = slot(second);
  fx.clock.now = second - 1;
  await fx.start();
  assert.match(fx.entries().at(-1).error, /grace period/);
  fx.clock.now = second;
  fx.clock.online = false;
  await fx.wake();
  assert.match(fx.entries().at(-1).error, /required browser offline/);
  assert.equal(fx.entries().length, 2);
  assert.deepEqual(fx.notifications, []);
  fx.clock.now = third;
  fx.clock.online = true;
  await fx.restart();
  assert.deepEqual(
    fx.entries().map((row) => row.outcome),
    ["missed", "missed", "fired"],
  );
  assert.deepEqual(fx.calls, [third]);
});
