// Focused unit tests verifying explicit, independent cursor semantics between
// Watcher browser.changes() baselines (watcher-baseline) and Patch Export ack
// watermarks (patch-export-ack), including owner/profile isolation and read-only
// bridge boundaries.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteChangeSetsStore } from "@graft/store";
import {
  WATCHER_BASELINE_CURSOR_KIND,
  changeSetsRequest,
  useChangeSets,
} from "../dist/host-requests.js";

test("changeSets cursor bridge is read-only, owner-isolated, and rejects cross-owner or mutating requests", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-cursor-2c-"));
  const store = new SqliteChangeSetsStore(dir);
  useChangeSets(store);
  t.after(async () => {
    useChangeSets(undefined);
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Before save: exists=false, empty keys.
  const empty = await changeSetsRequest({ changeSets: "cursor", name: "inbox" }, "routine:alice-1");
  assert.deepEqual(empty, {
    cursorKind: WATCHER_BASELINE_CURSOR_KIND,
    readOnly: true,
    owner: "routine:alice-1",
    name: "inbox",
    exists: false,
    count: 0,
    keys: [],
  });

  // Save baseline for alice and a separate baseline for bob with the same name.
  await changeSetsRequest(
    {
      changeSets: "save",
      name: "inbox",
      entries: [
        ["b", { id: "b" }],
        ["a", { id: "a" }],
        ["a", { id: "a-dup" }],
      ],
    },
    "routine:alice-1",
  );
  await changeSetsRequest(
    {
      changeSets: "save",
      name: "inbox",
      entries: [["z", { id: "z" }]],
    },
    "routine:bob-1",
  );

  // Read-only cursor view returns sorted unique keys and never mutates the baseline.
  const c1 = await changeSetsRequest({ changeSets: "cursor", name: "inbox" }, "routine:alice-1");
  const c2 = await changeSetsRequest({ changeSets: "cursor", name: "inbox" }, "routine:alice-1");
  assert.deepEqual(c1, {
    cursorKind: WATCHER_BASELINE_CURSOR_KIND,
    readOnly: true,
    owner: "routine:alice-1",
    name: "inbox",
    exists: true,
    count: 2,
    keys: ["a", "b"],
  });
  assert.deepEqual(c2, c1);

  // Owner isolation: bob sees only bob's keys; chat owner sees none.
  const bobCursor = await changeSetsRequest(
    { changeSets: "cursor", name: "inbox" },
    "routine:bob-1",
  );
  assert.deepEqual(bobCursor.keys, ["z"]);
  const chatCursor = await changeSetsRequest(
    { changeSets: "cursor", name: "inbox" },
    "chat:alice-1",
  );
  assert.equal(chatCursor.exists, false);

  // Cross-owner override in request is explicitly denied.
  await assert.rejects(
    () =>
      changeSetsRequest(
        { changeSets: "cursor", name: "inbox", owner: "routine:bob-1" },
        "routine:alice-1",
      ),
    /CURSOR_SCOPE_DENIED/,
  );

  // Matching explicit owner is allowed.
  const sameOwner = await changeSetsRequest(
    { changeSets: "cursor", name: "inbox", owner: "routine:alice-1" },
    "routine:alice-1",
  );
  assert.deepEqual(sameOwner.keys, ["a", "b"]);

  // Unknown / cross-cursor mutation actions are not handled by changeSetsRequest.
  for (const action of ["ack", "exportAck", "delete", "clear", "reset"]) {
    assert.equal(
      changeSetsRequest({ changeSets: action, name: "inbox" }, "routine:alice-1"),
      undefined,
    );
  }
  assert.equal(store.get("routine:alice-1", "inbox").length, 3);
});

test("watcher-baseline cursor kind is distinct from patch-export-ack and stays isolated per owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-cursor-sep-"));
  const changeStore = new SqliteChangeSetsStore(dir);
  useChangeSets(changeStore);
  t.after(async () => {
    useChangeSets(undefined);
    changeStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(WATCHER_BASELINE_CURSOR_KIND, "watcher-baseline");
  assert.notEqual(WATCHER_BASELINE_CURSOR_KIND, "patch-export-ack");

  await changeSetsRequest(
    {
      changeSets: "save",
      name: "pending-entries",
      entries: [
        ["p1", { postId: "p1", savedAt: "2026-12-29T09:00:00.000Z" }],
        ["p2", { postId: "p2", savedAt: "2026-12-29T09:05:00.000Z" }],
      ],
    },
    "routine:watcher-1",
  );
  const watcherCursor = await changeSetsRequest(
    { changeSets: "cursor", name: "pending-entries" },
    "routine:watcher-1",
  );
  assert.equal(watcherCursor.cursorKind, WATCHER_BASELINE_CURSOR_KIND);
  assert.equal(watcherCursor.count, 2);
  assert.deepEqual(watcherCursor.keys, ["p1", "p2"]);

  // A different owner namespace (e.g. patch export / another routine) never sees or mutates it.
  const otherCursor = await changeSetsRequest(
    { changeSets: "cursor", name: "pending-entries" },
    "patch-export:demo-inbox-x",
  );
  assert.equal(otherCursor.exists, false);
  assert.equal(otherCursor.count, 0);
  assert.deepEqual(otherCursor.keys, []);
});
