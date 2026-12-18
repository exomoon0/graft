import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../dist/migrations.js";
import {
  SqliteWatcherHistoryStore,
  WATCHER_HISTORY_MAX_TEXT,
} from "../dist/sqlite-watcher-history-store.js";

// A temp in-memory database migrated to the current schema, with one watcher row so the
// history foreign key is real. No daemon, no filesystem.

function fixture(t, options = {}) {
  const database = new Database(":memory:");
  migrate(database);
  database
    .prepare(
      `INSERT INTO chats (chat_id, title, working_directory, status, created_at, updated_at)
       VALUES ('chat-1', 'History', '/tmp', 'draft', '2026-01-01', '2026-01-01')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO routines (routine_id, chat_id, title, instruction, schedule_json, enabled, revision, created_at, updated_at)
       VALUES ('watcher-1', 'chat-1', 'Lamp price', 'Tell me.', '{"kind":"interval","everyMinutes":5}', 1, 1, '2026-01-01', '2026-01-01')`,
    )
    .run();
  t.after(() => database.close());
  return new SqliteWatcherHistoryStore(database, options);
}

const T0 = 1_700_000_000_000;

function seed(store) {
  for (let i = 0; i < 10; i += 1)
    store.recordPoint({
      watcherId: "watcher-1",
      site: "example.com",
      field: "price",
      ts: T0 + i * 1000,
      value: 100 + i,
      met: i === 9,
    });
  store.recordPoint({
    watcherId: "watcher-1",
    site: "example.com",
    field: "stock",
    ts: T0 + 500,
    value: "in",
  });
}

test("raw points: range boundaries are since-inclusive and until-exclusive", (t) => {
  const store = fixture(t);
  seed(store);
  const all = store.history({ watcherId: "watcher-1", field: "price" });
  assert.equal(all.kind, "points");
  assert.equal(all.points.length, 10);
  assert.equal(all.points[0].ts, T0);
  assert.equal(all.points[0].valueNum, 100);
  assert.equal(all.points.at(-1).met, true);

  const range = store.history({
    watcherId: "watcher-1",
    field: "price",
    sinceMs: T0 + 2000,
    untilMs: T0 + 5000,
  });
  assert.deepEqual(
    range.points.map((point) => point.valueNum),
    [102, 103, 104],
    "the point at since is in, the point at until is in the next range",
  );
});

test("field and site filters, and an empty range", (t) => {
  const store = fixture(t);
  seed(store);
  const stock = store.history({ watcherId: "watcher-1", field: "stock" });
  assert.deepEqual(
    stock.points.map((point) => [point.field, point.valueText, point.valueNum]),
    [["stock", "in", null]],
  );
  assert.equal(store.history({ watcherId: "watcher-1", site: "other.example" }).points.length, 0);
  assert.equal(
    store.history({ watcherId: "watcher-1", sinceMs: T0 + 60_000, untilMs: T0 + 120_000 }).points
      .length,
    0,
  );
  assert.equal(store.history({ watcherId: "missing" }).points.length, 0);
});

test("buckets aggregate count/min/max/mean per bucket, non-numeric rows counted not averaged", (t) => {
  const store = fixture(t);
  seed(store);
  // Bucket boundaries are epoch-aligned (floor(ts / bucketMs) * bucketMs), so T0's offset
  // inside its 3000 ms bucket decides the split: T0 % 3000 is 2000, giving buckets of
  // 1, 3, 3, 3 points — assert the aggregate math, not the alignment.
  const result = store.history({ watcherId: "watcher-1", field: "price", bucketMs: 3000 });
  assert.equal(result.kind, "buckets");
  assert.equal(result.bucketMs, 3000);
  assert.deepEqual(
    result.buckets.map((bucket) => [bucket.count, bucket.min, bucket.max, bucket.mean]),
    [
      [1, 100, 100, 100],
      [3, 101, 103, 102],
      [3, 104, 106, 105],
      [3, 107, 109, 108],
    ],
  );
  for (const bucket of result.buckets) {
    assert.equal(bucket.bucketStart % 3000, 0);
    assert.equal(bucket.numericCount, bucket.count);
  }
  const stock = store.history({ watcherId: "watcher-1", field: "stock", bucketMs: 3000 });
  assert.equal(stock.buckets.length, 1);
  assert.equal(stock.buckets[0].count, 1);
  assert.equal(stock.buckets[0].numericCount, 0);
  assert.equal(stock.buckets[0].min, null);
  assert.equal(stock.buckets[0].mean, null);
});

test("limits are enforced: default, explicit, clamp, and lastN returns newest oldest-first", (t) => {
  const store = fixture(t);
  seed(store);
  assert.equal(
    store.history({ watcherId: "watcher-1", field: "price", limit: 3 }).points.length,
    3,
  );
  assert.equal(
    store.history({ watcherId: "watcher-1", field: "price", limit: 50_000 }).points.length,
    10,
    "an over-max limit clamps instead of returning more than exists",
  );
  const last = store.history({ watcherId: "watcher-1", field: "price", lastN: 3 });
  assert.deepEqual(
    last.points.map((point) => point.valueNum),
    [107, 108, 109],
  );
  assert.throws(() => store.history({ limit: 0 }), /limit must be an integer/);
  assert.throws(() => store.history({ bucketMs: 0 }), /bucketMs must be an integer/);
  assert.throws(
    () => store.history({ sinceMs: T0 + 10, untilMs: T0 + 10 }),
    /sinceMs must be before untilMs/,
  );
});

test("filter values are bound, never interpolated: an injection-shaped field matches nothing", (t) => {
  const store = fixture(t);
  seed(store);
  const result = store.history({ watcherId: "watcher-1' OR '1'='1" });
  assert.equal(result.points.length, 0);
  const byField = store.history({ field: "price' OR watcher_id = 'watcher-1" });
  assert.equal(byField.points.length, 0);
});

test("recordCheck flattens a live check value and reads back (the scheduler write path)", (t) => {
  const store = fixture(t);
  const written = store.recordCheck(
    "watcher-1",
    { met: true, value: { price: "2499.50", title: "Lamp", inStock: true, note: null } },
    { ts: T0, site: "example.com" },
  );
  assert.equal(written, 4);
  const price = store.history({ watcherId: "watcher-1", field: "price" });
  assert.equal(price.points[0].valueNum, 2499.5, "a numeric string becomes a numeric point");
  assert.equal(price.points[0].site, "example.com");
  assert.equal(price.points[0].met, true);
  assert.equal(store.history({ watcherId: "watcher-1", field: "inStock" }).points[0].valueNum, 1);
  assert.equal(store.history({ watcherId: "watcher-1", field: "note" }).points[0].valueText, null);

  store.recordCheck("watcher-1", { met: false, error: "CHECK_FAILED: boom" }, { ts: T0 + 1000 });
  const failed = store.history({ watcherId: "watcher-1", sinceMs: T0 + 1000 });
  assert.equal(failed.points.length, 1);
  assert.match(failed.points[0].error, /CHECK_FAILED: boom/);
  assert.equal(failed.points[0].met, false);
});

test("prune deletes only older points", (t) => {
  const store = fixture(t);
  seed(store);
  assert.equal(store.prune(T0 + 5000), 6, "five price points plus the stock point at T0+500");
  assert.equal(store.history({ watcherId: "watcher-1" }).points.length, 5);
  assert.equal(store.prune(T0, "watcher-1"), 0);
});

test("entries group a check's fields with outcome, summary, explicit diff and changes", (t) => {
  const store = fixture(t);
  store.recordCheck(
    "watcher-1",
    { met: true, value: { price: 100, summary: "Lamp", diff: { price: -5 } } },
    { ts: T0, site: "example.com", watcherName: "Lamp price" },
  );
  store.recordCheck(
    "watcher-1",
    { met: false, value: { price: 90, summary: "Lamp" } },
    { ts: T0 + 60_000, site: "example.com", watcherName: "Lamp price" },
  );
  store.recordCheck(
    "watcher-1",
    { met: false, error: "CHECK_FAILED: timeout" },
    { ts: T0 + 120_000, site: "example.com", watcherName: "Lamp price" },
  );
  const result = store.entries({ watcherId: "watcher-1" });
  assert.equal(result.kind, "entries");
  assert.equal(result.entries.length, 3);
  const [first, second, third] = result.entries;
  assert.equal(first.watcherName, "Lamp price");
  assert.equal(first.outcome, "fired");
  assert.equal(first.met, true);
  assert.equal(first.at, new Date(T0).toISOString());
  assert.deepEqual(first.values, { price: 100, summary: "Lamp", diff: '{"price":-5}' });
  assert.equal(first.summary, "Lamp");
  assert.deepEqual(first.diff, { price: -5 });
  assert.equal(second.outcome, "unmet");
  assert.deepEqual(second.changes, { price: { before: 100, after: 90 } });
  assert.deepEqual(second.diff, { price: { before: 100, after: 90 } });
  assert.equal(third.outcome, "failed");
  assert.equal(third.error, "CHECK_FAILED: timeout");
  assert.deepEqual(
    store.entries({ watcherId: "watcher-1", lastN: 1 }).entries.map((entry) => entry.ts),
    [T0 + 120_000],
  );
  assert.deepEqual(
    store
      .entries({ watcherId: "watcher-1", sinceMs: T0 + 60_000, untilMs: T0 + 120_000 })
      .entries.map((entry) => entry.ts),
    [T0 + 60_000],
  );
});

test("secret-named fields, tokens, cards and oversized values are redacted and clipped", (t) => {
  const store = fixture(t);
  store.recordCheck(
    "watcher-1",
    {
      met: true,
      value: {
        price: 100,
        password: "hunter2",
        token: "Bearer abcdefghijkl",
        cookie: "sid=secret",
        apiKey: "sk-abcdefghijklmnop",
        note: "card 4111 1111 1111 1111",
        nested: { authorization: "Bearer zzzzzzzzzzzz", safe: "ok" },
        big: "x".repeat(2000),
      },
    },
    { ts: T0, watcherName: "Lamp" },
  );
  store.recordCheck("watcher-1", { met: false, error: "token=supersecret" }, { ts: T0 + 1 });
  const all = store.history({ watcherId: "watcher-1" });
  const text = JSON.stringify(all);
  for (const secret of [
    "hunter2",
    "abcdefghijkl",
    "sid=secret",
    "sk-abcdefghijklmnop",
    "4111",
    "zzzzzzzzzzzz",
    "supersecret",
  ])
    assert.equal(text.includes(secret), false, `${secret} must not reach SQLite`);
  assert.equal(
    store.history({ watcherId: "watcher-1", field: "password" }).points[0].valueText,
    "<redacted>",
  );
  const big = store.history({ watcherId: "watcher-1", field: "big" }).points[0];
  assert.equal(big.valueText.length, WATCHER_HISTORY_MAX_TEXT);
  const nested = store.history({ watcherId: "watcher-1", field: "nested" }).points[0];
  assert.match(nested.valueText, /<redacted>/);
  assert.match(nested.valueText, /"safe":"ok"/);
});

test("retention prunes old points and caps points per watcher on write", (t) => {
  const store = fixture(t, { retentionMs: 5000, maxPointsPerWatcher: 5 });
  for (let i = 0; i < 8; i += 1)
    store.recordPoint({
      watcherId: "watcher-1",
      field: "price",
      ts: T0 + i * 1000,
      value: 100 + i,
    });
  const points = store.history({ watcherId: "watcher-1" }).points;
  assert.deepEqual(
    points.map((point) => point.valueNum),
    [103, 104, 105, 106, 107],
    "older than the retention window and beyond the cap are pruned",
  );
  assert.equal(store.pruneRetention(T0 + 100_000), 5);
  assert.equal(store.history({ watcherId: "watcher-1" }).points.length, 0);
});
