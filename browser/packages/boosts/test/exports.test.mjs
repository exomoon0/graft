// Unit tests for scoped, explicitly granted patch exports (demo-inbox-x pending entries):
// grants/revocation, profile & patch isolation, strict field allowlist, repeated reads,
// explicit scoped ack, concurrent saves/unsave/re-save, and extension restart persistence.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEMO_INBOX_X_PATCH_ID,
  PENDING_ENTRIES_EXPORT,
  PATCH_EXPORT_CURSOR_KIND,
  createPatchExportStore,
  extractPendingEntries,
} from "../build-test/lib.mjs";

function makeMemoryStorage(initial = {}) {
  const kv = new Map(Object.entries(structuredClone(initial.kv ?? {})));
  const gm = new Map(Object.entries(structuredClone(initial.gm ?? {})));
  const valueLocks = new Map();

  const withValueLock = async (patchId, task) => {
    const prev = valueLocks.get(patchId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => current);
    valueLocks.set(patchId, tail);
    await prev.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (valueLocks.get(patchId) === tail) valueLocks.delete(patchId);
    }
  };

  return {
    snapshot() {
      return {
        kv: structuredClone(Object.fromEntries(kv)),
        gm: structuredClone(Object.fromEntries(gm)),
      };
    },
    adapter: {
      async getItem(key) {
        return kv.has(key) ? structuredClone(kv.get(key)) : undefined;
      },
      async setItem(key, value) {
        kv.set(key, structuredClone(value));
      },
      async getValues(patchId) {
        return structuredClone(gm.get(patchId) ?? {});
      },
    },
    async setValues(patchId, values) {
      gm.set(patchId, structuredClone(values));
    },
    async updateValues(patchId, mutator) {
      await withValueLock(patchId, async () => {
        const values = structuredClone(gm.get(patchId) ?? {});
        await mutator(values);
        gm.set(patchId, values);
      });
    },
  };
}

test("extractPendingEntries returns only normalized { postId, savedAt } and ignores arbitrary GM data", () => {
  const entries = extractPendingEntries({
    authToken: "secret-token",
    cookies: "session=xyz",
    notes: "private user draft",
    pending: [
      {
        postId: "2002",
        savedAt: "2026-12-29T06:00:00.000Z",
        text: "must never leak",
        url: "https://x.com/example/status/2002",
        author: "@someone",
      },
      {
        id: "1001",
        timestamp: Date.parse("2026-12-29T05:00:00.000Z"),
        extra: { secret: true },
      },
      { postId: "", savedAt: "2026-12-29T05:00:00.000Z" },
      { postId: "bad-ts", savedAt: "not-a-date" },
      { postId: "ctrl\u0000id", savedAt: "2026-12-29T05:00:00.000Z" },
    ],
  });

  assert.deepEqual(entries, [
    { postId: "1001", savedAt: "2026-12-29T05:00:00.000Z" },
    { postId: "2002", savedAt: "2026-12-29T06:00:00.000Z" },
  ]);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), ["postId", "savedAt"]);
  }
});

test("extractPendingEntries supports object-map pending storage shape", () => {
  const entries = extractPendingEntries({
    pending: {
      p2: { savedAt: "2026-12-29T07:00:00.000Z", body: "strip me" },
      p1: Date.parse("2026-12-29T06:30:00.000Z"),
    },
    apiKey: "should-not-appear",
  });
  assert.deepEqual(entries, [
    { postId: "p1", savedAt: "2026-12-29T06:30:00.000Z" },
    { postId: "p2", savedAt: "2026-12-29T07:00:00.000Z" },
  ]);
});

test("ungranted and revoked access are denied without losing queue or ack state", async () => {
  const mem = makeMemoryStorage();
  await mem.setValues(DEMO_INBOX_X_PATCH_ID, {
    secret: "do-not-expose",
    pending: [{ postId: "111", savedAt: "2026-12-29T01:00:00.000Z", draft: "hidden" }],
  });
  const store = createPatchExportStore(mem.adapter);
  const scope = {
    profile: "work",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };

  await assert.rejects(() => store.read(scope), /EXPORT_DENIED/);
  await assert.rejects(
    () =>
      store.ack({ ...scope, entries: [{ postId: "111", savedAt: "2026-12-29T01:00:00.000Z" }] }),
    /EXPORT_DENIED/,
  );

  await assert.rejects(
    () => store.grant({ ...scope, exportName: "dump-all-gm" }),
    /EXPORT_UNKNOWN/,
  );

  await store.grant(scope);
  const firstRead = await store.read(scope);
  assert.deepEqual(firstRead.entries, [{ postId: "111", savedAt: "2026-12-29T01:00:00.000Z" }]);

  const revoked = await store.revoke(scope);
  assert.deepEqual(revoked, { revoked: true, count: 1 });

  await assert.rejects(() => store.read(scope), /EXPORT_DENIED/);
  await assert.rejects(
    () =>
      store.ack({ ...scope, entries: [{ postId: "111", savedAt: "2026-12-29T01:00:00.000Z" }] }),
    /EXPORT_DENIED/,
  );

  // Re-granting restores visibility of the unacked entry.
  await store.grant(scope);
  const afterRegrant = await store.read(scope);
  assert.deepEqual(afterRegrant.entries, [{ postId: "111", savedAt: "2026-12-29T01:00:00.000Z" }]);
});

test("profile and patch isolation are strictly enforced for grants and acks", async () => {
  const mem = makeMemoryStorage();
  await mem.setValues(DEMO_INBOX_X_PATCH_ID, {
    pending: [{ postId: "shared-1", savedAt: "2026-12-29T02:00:00.000Z" }],
  });
  await mem.setValues("other-patch", {
    pending: [{ postId: "other-1", savedAt: "2026-12-29T02:00:00.000Z" }],
  });

  const store = createPatchExportStore(mem.adapter);
  const profileA = {
    profile: "profile-a",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };
  const profileB = {
    profile: "profile-b",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };
  const otherPatch = {
    profile: "profile-a",
    patchId: "other-patch",
    exportName: PENDING_ENTRIES_EXPORT,
  };

  await store.grant(profileA);
  await assert.rejects(() => store.read(profileB), /EXPORT_DENIED/);
  await assert.rejects(() => store.read(otherPatch), /EXPORT_DENIED/);

  await store.grant(profileB);
  await store.grant(otherPatch);

  // Acking on profile-a does not affect profile-b or other-patch.
  const ackRes = await store.ack({
    ...profileA,
    entries: [{ postId: "shared-1", savedAt: "2026-12-29T02:00:00.000Z" }],
  });
  assert.equal(ackRes.acked, 1);

  assert.deepEqual((await store.read(profileA)).entries, []);
  assert.deepEqual((await store.read(profileB)).entries, [
    { postId: "shared-1", savedAt: "2026-12-29T02:00:00.000Z" },
  ]);
  assert.deepEqual((await store.read(otherPatch)).entries, [
    { postId: "other-1", savedAt: "2026-12-29T02:00:00.000Z" },
  ]);
  assert.equal((await store.list("profile-a")).length, 2);
  assert.equal((await store.list("profile-b")).length, 1);
});

test("repeated reads never advance the queue", async () => {
  const mem = makeMemoryStorage();
  await mem.setValues(DEMO_INBOX_X_PATCH_ID, {
    pending: [
      { postId: "a", savedAt: "2026-12-29T03:00:00.000Z" },
      { postId: "b", savedAt: "2026-12-29T03:01:00.000Z" },
    ],
  });
  const store = createPatchExportStore(mem.adapter);
  const scope = {
    profile: "main",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };
  await store.grant(scope);

  const expected = [
    { postId: "a", savedAt: "2026-12-29T03:00:00.000Z" },
    { postId: "b", savedAt: "2026-12-29T03:01:00.000Z" },
  ];
  for (let i = 0; i < 4; i++) {
    const read = await store.read(scope);
    assert.deepEqual(read.entries, expected);
    assert.equal(read.count, 2);
  }
});

test("concurrent saves, unsave, re-save, stale ack, and concurrent acks behave deterministically", async () => {
  const mem = makeMemoryStorage();
  const store = createPatchExportStore(mem.adapter);
  const scope = {
    profile: "main",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };
  await store.grant(scope);

  // Concurrent saves must not lose any entry.
  await Promise.all([
    mem.updateValues(DEMO_INBOX_X_PATCH_ID, async (values) => {
      await Promise.resolve();
      const pending = Array.isArray(values.pending) ? values.pending : [];
      pending.push({ postId: "c1", savedAt: "2026-12-29T04:00:00.000Z" });
      values.pending = pending;
    }),
    mem.updateValues(DEMO_INBOX_X_PATCH_ID, async (values) => {
      await Promise.resolve();
      const pending = Array.isArray(values.pending) ? values.pending : [];
      pending.push({ postId: "c2", savedAt: "2026-12-29T04:01:00.000Z" });
      values.pending = pending;
    }),
    mem.updateValues(DEMO_INBOX_X_PATCH_ID, async (values) => {
      await Promise.resolve();
      const pending = Array.isArray(values.pending) ? values.pending : [];
      pending.push({ postId: "c3", savedAt: "2026-12-29T04:02:00.000Z" });
      values.pending = pending;
    }),
  ]);
  assert.deepEqual(
    (await store.read(scope)).entries.map((e) => e.postId),
    ["c1", "c2", "c3"],
  );

  // Concurrent acks for c1 and c2 both persist.
  await Promise.all([
    store.ack({ ...scope, entries: [{ postId: "c1", savedAt: "2026-12-29T04:00:00.000Z" }] }),
    store.ack({ ...scope, entries: [{ postId: "c2", savedAt: "2026-12-29T04:01:00.000Z" }] }),
  ]);
  assert.deepEqual(
    (await store.read(scope)).entries.map((e) => e.postId),
    ["c3"],
  );

  // Unsave c3 -> queue is empty.
  await mem.updateValues(DEMO_INBOX_X_PATCH_ID, (values) => {
    values.pending = (values.pending ?? []).filter((item) => item.postId !== "c3");
  });
  assert.deepEqual((await store.read(scope)).entries, []);

  // Re-save c1 with a newer timestamp -> resurfaces as pending.
  await mem.updateValues(DEMO_INBOX_X_PATCH_ID, (values) => {
    const pending = (values.pending ?? []).filter((item) => item.postId !== "c1");
    pending.push({ postId: "c1", savedAt: "2026-12-29T05:00:00.000Z" });
    values.pending = pending;
  });
  assert.deepEqual((await store.read(scope)).entries, [
    { postId: "c1", savedAt: "2026-12-29T05:00:00.000Z" },
  ]);

  // A stale ack for the older save must NOT suppress the newer re-save.
  const stale = await store.ack({
    ...scope,
    entries: [{ postId: "c1", savedAt: "2026-12-29T04:00:00.000Z" }],
  });
  assert.equal(stale.acked, 0);
  assert.equal(stale.skipped, 1);
  assert.deepEqual((await store.read(scope)).entries, [
    { postId: "c1", savedAt: "2026-12-29T05:00:00.000Z" },
  ]);
});

test("grants, pending entries, and ack watermarks survive extension restart", async () => {
  const mem1 = makeMemoryStorage();
  await mem1.setValues(DEMO_INBOX_X_PATCH_ID, {
    pending: [
      { postId: "r1", savedAt: "2026-12-29T08:00:00.000Z" },
      { postId: "r2", savedAt: "2026-12-29T08:05:00.000Z" },
    ],
  });
  const scope = {
    profile: "main",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };

  const before = createPatchExportStore(mem1.adapter);
  await before.grant(scope);
  await before.ack({ ...scope, entries: [{ postId: "r1", savedAt: "2026-12-29T08:00:00.000Z" }] });

  // Simulate extension restart: fresh store instance over the persisted snapshot.
  const mem2 = makeMemoryStorage(mem1.snapshot());
  const after = createPatchExportStore(mem2.adapter);
  assert.equal((await after.list("main")).length, 1);
  assert.deepEqual((await after.read(scope)).entries, [
    { postId: "r2", savedAt: "2026-12-29T08:05:00.000Z" },
  ]);

  // Removing a patch clears its grants and acks only.
  await after.grant({
    profile: "main",
    patchId: "keep-me",
    exportName: PENDING_ENTRIES_EXPORT,
  });
  await after.removePatch(DEMO_INBOX_X_PATCH_ID);
  assert.deepEqual(
    (await after.list("main")).map((g) => g.patchId),
    ["keep-me"],
  );
  await assert.rejects(() => after.read(scope), /EXPORT_DENIED/);
});

test("cursor() is read-only, grant-scoped, profile-isolated, and tracks monotonic ack watermarks", async () => {
  const mem = makeMemoryStorage();
  let setItemCalls = 0;
  const trackingAdapter = {
    getItem: (key) => mem.adapter.getItem(key),
    setItem: (key, value) => {
      setItemCalls++;
      return mem.adapter.setItem(key, value);
    },
    getValues: (patchId) => mem.adapter.getValues(patchId),
  };

  await mem.setValues(DEMO_INBOX_X_PATCH_ID, {
    pending: [
      { postId: "p1", savedAt: "2026-12-29T10:00:00.000Z" },
      { postId: "p2", savedAt: "2026-12-29T10:05:00.000Z" },
      { postId: "p1", savedAt: "2026-12-29T10:02:00.000Z" }, // deduped to newer savedAt
    ],
  });

  const store = createPatchExportStore(trackingAdapter, () =>
    Date.parse("2026-12-29T12:00:00.000Z"),
  );
  const profileA = {
    profile: "profile-a",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };
  const profileB = {
    profile: "profile-b",
    patchId: DEMO_INBOX_X_PATCH_ID,
    exportName: PENDING_ENTRIES_EXPORT,
  };

  // Ungranted cursor read is denied and does not write storage.
  await assert.rejects(() => store.cursor(profileA), /EXPORT_DENIED/);
  assert.equal(setItemCalls, 0);

  await store.grant(profileA);
  await store.grant(profileB);
  const writesAfterGrant = setItemCalls;

  // Initial cursor before any ack: strictly read-only, zero writes.
  const c0 = await store.cursor(profileA);
  const c0Repeat = await store.cursor(profileA);
  assert.equal(setItemCalls, writesAfterGrant);
  assert.deepEqual(c0, {
    ...profileA,
    cursorKind: PATCH_EXPORT_CURSOR_KIND,
    readOnly: true,
    watermarks: {},
    watermarkCount: 0,
    latestWatermark: null,
    pendingCount: 2,
    readAt: "2026-12-29T12:00:00.000Z",
  });
  assert.deepEqual(c0Repeat, c0);

  // Ack p1 on profile-a; profile-b cursor stays untouched.
  await store.ack({
    ...profileA,
    entries: [{ postId: "p1", savedAt: "2026-12-29T10:02:00.000Z" }],
  });
  const writesAfterAck = setItemCalls;

  const c1A = await store.cursor(profileA);
  const c1B = await store.cursor(profileB);
  assert.equal(setItemCalls, writesAfterAck);
  assert.deepEqual(c1A.watermarks, { p1: "2026-12-29T10:02:00.000Z" });
  assert.equal(c1A.watermarkCount, 1);
  assert.equal(c1A.latestWatermark, "2026-12-29T10:02:00.000Z");
  assert.equal(c1A.pendingCount, 1);
  assert.deepEqual(c1B.watermarks, {});
  assert.equal(c1B.pendingCount, 2);

  // Stale ack retry does not move watermark backward; newer re-save increments pendingCount.
  const stale = await store.ack({
    ...profileA,
    entries: [{ postId: "p1", savedAt: "2026-12-29T10:00:00.000Z" }],
  });
  assert.equal(stale.acked, 0);
  assert.equal(stale.skipped, 1);
  await mem.updateValues(DEMO_INBOX_X_PATCH_ID, (values) => {
    values.pending.push({ postId: "p1", savedAt: "2026-12-29T11:00:00.000Z" });
  });
  const c2A = await store.cursor(profileA);
  assert.deepEqual(c2A.watermarks, { p1: "2026-12-29T10:02:00.000Z" });
  assert.equal(c2A.pendingCount, 2);

  // Revoking access blocks cursor inspection without deleting the underlying watermarks.
  await store.revoke(profileA);
  await assert.rejects(() => store.cursor(profileA), /EXPORT_DENIED/);
  await store.grant(profileA);
  const c3A = await store.cursor(profileA);
  assert.deepEqual(c3A.watermarks, { p1: "2026-12-29T10:02:00.000Z" });
});
