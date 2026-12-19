// watcher.history() over the daemon's SQLite store: name/id resolution, grouped entries with
// outcomes/values/diffs, filters, unknown/empty/ambiguous watchers, routine-tool history action,
// and persistence across a daemon restart.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { createRoutineScopeChat, runExternalRoutine } from "../dist/routine-tool.js";
import { watcherHistoryCall } from "../dist/watcher-history.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "graft-watcher-history-"));
  const data = join(root, "data");
  const store = openChatStore(data);
  t.after(async () => {
    if (store.close) store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, data, store };
}

function createWatcher(store, data, title, sites = ["shop.example"]) {
  const chat = createRoutineScopeChat(store, data, title, "cli");
  const now = new Date().toISOString();
  return store.createRoutine({
    routineId: randomUUID(),
    chatId: chat.chatId,
    title,
    instruction: `Watch ${title}.`,
    check: "return { price: 100 }",
    checkShell: null,
    sites,
    listen: null,
    schedule: { kind: "interval", everyMinutes: 5, anchorUtc: now, timeZone: "UTC" },
    nextDueAt: now,
    requiredBrowserInstanceId: null,
    webhook: null,
    webhookOnly: false,
    effect: "read",
    enabled: true,
    deletedAt: null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
}

const T0 = Date.parse("2026-12-01T09:00:00.000Z");

function seed(store, routine) {
  store.watcherHistory.recordCheck(
    routine.routineId,
    { met: true, value: { price: 120, summary: "Lamp", diff: { price: -5 } } },
    { ts: T0, site: "shop.example", watcherName: routine.title },
  );
  store.watcherHistory.recordCheck(
    routine.routineId,
    { met: false, value: { price: 110, summary: "Lamp", token: "Bearer abcdefghijkl" } },
    { ts: T0 + 60_000, site: "shop.example", watcherName: routine.title },
  );
  store.watcherHistory.recordCheck(
    routine.routineId,
    { met: true, value: { price: 95, summary: "Lamp" } },
    { ts: T0 + 120_000, site: "shop.example", watcherName: routine.title },
  );
}

test("watcher.history reads entries by name or id with values, outcomes and diffs", async (t) => {
  const { data, store } = await fixture(t);
  const routine = createWatcher(store, data, "Lamp price");
  seed(store, routine);

  const byName = watcherHistoryCall(store, { name: "lamp price" });
  assert.equal(byName.kind, "entries");
  assert.equal(byName.watcher.routineId, routine.routineId);
  assert.equal(byName.watcher.title, "Lamp price");
  assert.equal(byName.count, 3);
  assert.deepEqual(
    byName.entries.map((entry) => [entry.outcome, entry.values.price]),
    [
      ["fired", 120],
      ["unmet", 110],
      ["fired", 95],
    ],
  );
  assert.equal(byName.entries[0].summary, "Lamp");
  assert.deepEqual(byName.entries[0].diff, { price: -5 });
  assert.deepEqual(byName.entries[2].diff.price, { before: 110, after: 95 });
  assert.equal(JSON.stringify(byName).includes("abcdefghijkl"), false, "tokens are redacted");

  const byId = watcherHistoryCall(store, { name: routine.routineId, limit: 2 });
  assert.equal(byId.count, 2);
  const ranged = watcherHistoryCall(store, {
    name: "Lamp price",
    since: new Date(T0 + 60_000).toISOString(),
    until: new Date(T0 + 120_000).toISOString(),
  });
  assert.deepEqual(
    ranged.entries.map((entry) => entry.ts),
    [T0 + 60_000],
  );
  const filtered = watcherHistoryCall(store, { name: "Lamp price", field: "summary" });
  assert.deepEqual(
    filtered.entries.map((entry) => entry.values),
    [{ summary: "Lamp" }, { summary: "Lamp" }, { summary: "Lamp" }],
  );
  const last = watcherHistoryCall(store, { name: "Lamp price", lastN: 1 });
  assert.deepEqual(
    last.entries.map((entry) => entry.ts),
    [T0 + 120_000],
  );
  const raw = watcherHistoryCall(store, { name: "Lamp price", raw: true, field: "price" });
  assert.equal(raw.kind, "points");
  assert.equal(raw.count, 3);
  const buckets = watcherHistoryCall(store, {
    name: "Lamp price",
    field: "price",
    bucketMs: 120_000,
  });
  assert.equal(buckets.kind, "buckets");
  assert.ok(buckets.buckets.length >= 1);
  assert.equal(buckets.buckets[0].max, 120);
});

test("unknown, empty, ambiguous and invalid watcher history queries are clear", async (t) => {
  const { data, store } = await fixture(t);
  const routine = createWatcher(store, data, "Lamp price");
  const empty = watcherHistoryCall(store, { name: "Lamp price" });
  assert.equal(empty.kind, "entries");
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.entries, []);
  await assert.rejects(
    async () => watcherHistoryCall(store, { name: "Missing watcher" }),
    /No watcher "Missing watcher".*graft watchers list/s,
  );
  await assert.rejects(
    async () => watcherHistoryCall(store, { name: "" }),
    /name or id is required/,
  );
  await assert.rejects(
    async () => watcherHistoryCall(store, { name: "Lamp price", since: "not-a-date" }),
    /since must be an ISO time/,
  );
  await assert.rejects(
    async () => watcherHistoryCall(store, { name: "Lamp price", limit: 0 }),
    /limit must be an integer between 1 and 1000/,
  );
  await assert.rejects(
    async () =>
      watcherHistoryCall(store, {
        name: "Lamp price",
        since: "2026-12-02T00:00:00Z",
        until: "2026-12-01T00:00:00Z",
      }),
    /since must be before until/,
  );

  const duplicate = createWatcher(store, data, "Lamp price");
  await assert.rejects(
    async () => watcherHistoryCall(store, { name: "Lamp price" }),
    new RegExp(`matches 2 watchers.*${routine.routineId}.*${duplicate.routineId}`),
  );
  const byId = watcherHistoryCall(store, { name: duplicate.routineId });
  assert.equal(byId.watcher.routineId, duplicate.routineId);
});

test("routine tool history refuses a foreign owner and persists across restart", async (t) => {
  const { data, store } = await fixture(t);
  const routine = createWatcher(store, data, "Flight fare", ["flights.example"]);
  seed(store, routine);
  const options = (session) => ({
    store,
    watcherHistory: store.watcherHistory,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session,
    args: { action: "history", name: "Flight fare", limit: 5 },
  });
  await assert.rejects(() => runExternalRoutine(options("mcp")), /No watcher/);
  const own = await runExternalRoutine(options("cli"));
  assert.equal(own.watcher.routineId, routine.routineId);
  assert.equal(own.count, 3);

  // Persistence across a daemon restart: a fresh store on the same data directory reads it back.
  store.close();
  const reopened = openChatStore(data);
  t.after(() => reopened.close());
  const afterRestart = watcherHistoryCall(reopened, { name: "Flight fare" });
  assert.equal(afterRestart.count, 3);
  assert.equal(afterRestart.entries[0].values.price, 120);
});
