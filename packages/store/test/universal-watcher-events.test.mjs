import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../dist/migrations.js";
import { SqliteWatcherHistoryStore } from "../dist/sqlite-watcher-history-store.js";
import { isUnknownGapEntry, recordWatcherGap } from "../dist/sqlite-watcher-events.js";

function fixture(t) {
  const database = new Database(":memory:");
  migrate(database);
  database
    .prepare(
      `INSERT INTO chats (chat_id, title, working_directory, status, created_at, updated_at)
       VALUES ('chat-1', 'Gaps', '/tmp', 'draft', '2026-01-01', '2026-01-01')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO routines (routine_id, chat_id, title, instruction, schedule_json, enabled, revision, created_at, updated_at)
       VALUES ('watcher-1', 'chat-1', 'Stock watch', 'Check.', '{"kind":"interval","everyMinutes":5}', 1, 1, '2026-01-01', '2026-01-01')`,
    )
    .run();
  t.after(() => database.close());
  return new SqliteWatcherHistoryStore(database);
}

const T0 = 1_700_000_000_000;

test("unknown_gap entries are explicit and preserve diff baseline across unobserved intervals", (t) => {
  const store = fixture(t);
  store.recordCheck(
    "watcher-1",
    { met: false, value: { price: 100 } },
    { ts: T0, site: "shop.example", watcherName: "Stock watch" },
  );
  recordWatcherGap(store, {
    watcherId: "watcher-1",
    watcherName: "Stock watch",
    site: "shop.example",
    reason: "daemon_restart",
    fromMs: T0 + 1000,
    toMs: T0 + 60_000,
  });
  store.recordCheck(
    "watcher-1",
    { met: true, value: { price: 85 } },
    { ts: T0 + 120_000, site: "shop.example", watcherName: "Stock watch" },
  );

  const result = store.entries({ watcherId: "watcher-1" });
  assert.equal(result.entries.length, 3);
  const [before, gap, after] = result.entries;
  assert.equal(before.outcome, "unmet");
  assert.equal(isUnknownGapEntry(before), false);

  assert.equal(gap.outcome, "unknown_gap");
  assert.equal(isUnknownGapEntry(gap), true);
  assert.match(gap.error, /unknown_gap:daemon_restart/);
  assert.equal(gap.changes, undefined);

  assert.equal(after.outcome, "fired");
  assert.deepEqual(after.changes, { price: { before: 100, after: 85 } });
});
