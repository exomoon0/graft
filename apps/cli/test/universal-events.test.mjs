import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendEventLogResult,
  pruneEventLog,
  readEventLogWindow,
  recordUnknownGap,
} from "@graft/location";
import { EventHub, GAP_EVENT } from "../dist/mcp-events.js";

async function makeDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-universal-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(dir, opts = {}) {
  const sent = [];
  let activeCaller = opts.caller;
  const hub = new EventHub({
    dataDirectory: dir,
    notify: (method, params) => sent.push({ method, params }),
    pollMs: opts.pollMs ?? 100_000,
    ...(opts.tap ? { tap: opts.tap } : {}),
    ...(opts.defaultMaxBuffer !== undefined ? { defaultMaxBuffer: opts.defaultMaxBuffer } : {}),
    ...(activeCaller !== undefined ? { caller: () => activeCaller } : {}),
  });
  return {
    hub,
    sent,
    setCaller(next) {
      activeCaller = next;
    },
  };
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("typed subscriptions filter by source, eventTypes, origin/site, and routineId", async (t) => {
  const dir = await makeDir(t);
  const { hub } = makeHub(dir);
  t.after(() => hub.close());

  await appendEventLogResult(dir, {
    kind: "watcher",
    routineId: "r-poll",
    site: "shop.example.com",
    title: "Price poll",
    value: { price: 10 },
    firedAt: new Date(1000).toISOString(),
  });
  await appendEventLogResult(dir, {
    kind: "listener",
    routineId: "r-live",
    site: "api.shop.example.com",
    title: "Live hook",
    value: { price: 9 },
    firedAt: new Date(2000).toISOString(),
  });
  await appendEventLogResult(dir, {
    kind: "notification",
    routineId: "",
    site: "mail.example.org",
    title: "New mail",
    value: { body: "hi" },
    firedAt: new Date(3000).toISOString(),
  });

  const polledOnly = await hub.poll({
    name: "graft/routine.fired",
    filter: { source: "polled_diff" },
    cursor: "0",
  });
  assert.deepEqual(
    polledOnly.events.map((e) => [e.data.routineId, e.source, e.kind]),
    [["r-poll", "polled_diff", "watcher"]],
  );

  const directOrigin = await hub.poll({
    name: "graft/routine.fired",
    filter: { source: "direct_event", origin: "example.com" },
    cursor: "0",
  });
  assert.deepEqual(
    directOrigin.events.map((e) => [e.data.routineId, e.source, e.kind]),
    [["r-live", "direct_event", "listener"]],
  );

  const typed = await hub.poll({
    name: "graft/routine.fired",
    filter: { eventTypes: ["listener"], routineId: "r-live" },
    cursor: "0",
  });
  assert.equal(typed.events.length, 1);
  assert.equal(typed.events[0].eventId, "evt:2");

  const notif = await hub.poll({
    name: "graft/notification.received",
    cursor: "0",
  });
  assert.equal(notif.events.length, 1);
  assert.equal(notif.events[0].source, "direct_event");

  await assert.rejects(
    hub.subscribe({ name: "graft/routine.fired", filter: { source: "magic" } }),
    /Invalid event source/,
  );
  await assert.rejects(
    hub.subscribe({ name: "graft/routine.fired", filter: { eventTypes: ["bogus"] } }),
    /Unknown event type/,
  );
});

test("scoped replay, cross-owner isolation fails closed, and independent delivery receipts (ack)", async (t) => {
  const dir = await makeDir(t);
  const alice = { principal: "owner:alice", session: "s-alice" };
  const bob = { principal: "owner:bob", session: "s-bob" };
  const { hub, setCaller } = makeHub(dir, { caller: alice });
  t.after(() => hub.close());

  await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:alice",
    routineId: "alice-w1",
    site: "a.example",
    title: "Alice 1",
    value: { n: 1 },
    firedAt: new Date(1000).toISOString(),
  });
  await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:alice",
    routineId: "alice-w2",
    site: "a.example",
    title: "Alice 2",
    value: { n: 2 },
    firedAt: new Date(2000).toISOString(),
  });
  await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:bob",
    routineId: "bob-w1",
    site: "b.example",
    title: "Bob 1",
    value: { n: 3 },
    firedAt: new Date(3000).toISOString(),
  });

  const subA1 = await hub.subscribe({ name: "graft/watcher.fired", cursor: "0" });
  const subA2 = await hub.subscribe({ name: "graft/watcher.fired", cursor: "0" });
  setCaller(bob);
  const subB = await hub.subscribe({ name: "graft/watcher.fired", cursor: "0" });

  // Bob cannot poll, ack, or unsubscribe Alice's subscription.
  await assert.rejects(
    hub.poll({ subscriptionId: subA1.subscriptionId }),
    /Unknown subscriptionId/,
  );
  await assert.rejects(
    hub.ack({ subscriptionId: subA1.subscriptionId, cursor: "1" }),
    /Unknown subscriptionId/,
  );
  assert.deepEqual(await hub.unsubscribe({ subscriptionId: subA1.subscriptionId }), {
    unsubscribed: false,
  });

  // Bob only sees Bob's own event when replaying from cursor 0.
  const bobPoll = await hub.poll({ subscriptionId: subB.subscriptionId });
  assert.deepEqual(
    bobPoll.events.map((e) => e.data.routineId),
    ["bob-w1"],
  );

  // Alice's two subscriptions track cursors and acks independently.
  setCaller(alice);
  const a1Poll = await hub.poll({ subscriptionId: subA1.subscriptionId, limit: 1 });
  assert.equal(a1Poll.events.length, 1);
  assert.equal(a1Poll.events[0].data.routineId, "alice-w1");
  const ack1 = await hub.ack({ subscriptionId: subA1.subscriptionId, cursor: a1Poll.cursor });
  assert.equal(ack1.acknowledged, true);
  assert.equal(ack1.ackedCursor, a1Poll.cursor);
  assert.equal(ack1.ackedCount, 1);

  // Cannot ack ahead of delivered cursor.
  await assert.rejects(
    hub.ack({ subscriptionId: subA1.subscriptionId, cursor: "99" }),
    /ahead of delivered cursor/,
  );

  // subA2 is completely unaffected by subA1's cursor & ack.
  const a2Poll = await hub.poll({ subscriptionId: subA2.subscriptionId });
  assert.deepEqual(
    a2Poll.events.map((e) => e.data.routineId),
    ["alice-w1", "alice-w2"],
  );
  assert.equal(a2Poll.ackedCursor, "0");
});

test("deduplication prevents double-recording and double-delivery per owner", async (t) => {
  const dir = await makeDir(t);
  const first = await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:alice",
    idempotencyKey: "dup-key-1",
    routineId: "w1",
    site: "a.example",
    title: "Watch 1",
    value: { price: 10 },
    firedAt: new Date(1000).toISOString(),
  });
  const second = await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:alice",
    idempotencyKey: "dup-key-1",
    routineId: "w1",
    site: "a.example",
    title: "Watch 1",
    value: { price: 10 },
    firedAt: new Date(1001).toISOString(),
  });
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.record.cursor, first.record.cursor);

  // Same key for a different owner is isolated and recorded independently.
  const bob = await appendEventLogResult(dir, {
    kind: "watcher",
    ownerPrincipal: "owner:bob",
    idempotencyKey: "dup-key-1",
    routineId: "w2",
    site: "b.example",
    title: "Watch 2",
    value: { price: 20 },
    firedAt: new Date(1002).toISOString(),
  });
  assert.equal(bob.deduplicated, false);
  assert.notEqual(bob.record.cursor, first.record.cursor);

  const win = await readEventLogWindow(dir);
  assert.equal(win.records.length, 2);
});

test("retention pruning emits explicit unknown_gap marker when replay cursor predates retained history", async (t) => {
  const dir = await makeDir(t);
  const base = 1_700_000_000_000;
  for (let i = 1; i <= 5; i += 1) {
    await appendEventLogResult(dir, {
      kind: "watcher",
      routineId: `r${i}`,
      site: "a.example",
      title: `Check ${i}`,
      value: { i },
      firedAt: new Date(base + i * 1000).toISOString(),
    });
  }

  const pruned = await pruneEventLog(dir, { maxRecords: 2, nowMs: base + 10_000 });
  assert.equal(pruned.prunedCount, 3);
  assert.equal(pruned.truncatedBeforeCursor, 3);

  const { hub } = makeHub(dir);
  t.after(() => hub.close());

  const sub = await hub.subscribe({ name: "graft/watcher.fired", cursor: "0" });
  assert.equal(sub.truncated, true);
  assert.equal(sub.gap.kind, "unknown_gap");
  assert.equal(sub.gap.reason, "pruned");
  assert.equal(sub.gap.toCursor, "3");

  const replayed = await hub.poll({ subscriptionId: sub.subscriptionId });
  assert.equal(replayed.truncated, true);
  assert.equal(replayed.gap.reason, "pruned");
  assert.equal(replayed.gap.fromCursor, "0");
  assert.equal(replayed.gap.toCursor, "3");
  assert.deepEqual(
    replayed.events.map((e) => e.data.routineId),
    ["r4", "r5"],
  );

  // Explicit gap stream also includes the durable unknown_gap marker.
  const gaps = await hub.poll({ name: GAP_EVENT, cursor: "0" });
  assert.ok(gaps.events.length >= 1);
  assert.equal(gaps.events[0].kind, "unknown_gap");
  assert.equal(gaps.events[0].gapReason, "pruned");
});

test("age-based retention pruning and explicit unobserved interval gaps persist across restart", async (t) => {
  const dir = await makeDir(t);
  const base = 1_700_000_000_000;
  await appendEventLogResult(dir, {
    kind: "watcher",
    routineId: "old",
    site: "a.example",
    title: "Old",
    value: { v: 1 },
    firedAt: new Date(base).toISOString(),
  });
  await recordUnknownGap(dir, {
    reason: "daemon_restart",
    routineId: "r1",
    site: "a.example",
    fromMs: base + 1000,
    toMs: base + 60_000,
    firedAt: new Date(base + 60_000).toISOString(),
  });

  const pruned = await pruneEventLog(dir, { maxAgeMs: 10_000, nowMs: base + 65_000 });
  assert.equal(pruned.prunedCount, 1);

  // Simulate restart with a fresh EventHub instance reading the same directory.
  const { hub: restarted } = makeHub(dir);
  t.after(() => restarted.close());
  const gaps = await restarted.poll({ name: GAP_EVENT, cursor: "0" });
  assert.equal(gaps.truncated, true);
  assert.ok(gaps.events.some((e) => e.gapReason === "daemon_restart"));
  assert.ok(gaps.events.some((e) => e.gapReason === "pruned"));
});

test("backpressure enforces maxBuffer with drop_oldest and drop_newest and reports overflow", async (t) => {
  const dir = await makeDir(t);
  for (let i = 1; i <= 5; i += 1) {
    await appendEventLogResult(dir, {
      kind: "watcher",
      routineId: `r${i}`,
      site: "a.example",
      title: `Check ${i}`,
      value: { i },
      firedAt: new Date(1000 + i).toISOString(),
    });
  }

  const { hub } = makeHub(dir);
  t.after(() => hub.close());

  const oldest = await hub.poll({
    name: "graft/watcher.fired",
    cursor: "0",
    maxBuffer: 2,
    dropPolicy: "drop_oldest",
  });
  assert.equal(oldest.overflowed, true);
  assert.equal(oldest.dropped, 3);
  assert.deepEqual(
    oldest.events.map((e) => e.data.routineId),
    ["r4", "r5"],
  );

  const newest = await hub.poll({
    name: "graft/watcher.fired",
    cursor: "0",
    maxBuffer: 2,
    dropPolicy: "drop_newest",
  });
  assert.equal(newest.overflowed, true);
  assert.equal(newest.dropped, 3);
  assert.deepEqual(
    newest.events.map((e) => e.data.routineId),
    ["r1", "r2"],
  );
});

test("unsubscribe stops delivery and graft/tap deduplicates by eventId with direct_event source", async (t) => {
  const dir = await makeDir(t);
  const listeners = new Set();
  const tapSource = {
    resolveTab: (ref) => ref ?? 5,
    install: () => undefined,
    remove: () => undefined,
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (frame) => listeners.forEach((l) => l(frame)),
  };
  const { hub, sent } = makeHub(dir, { tap: tapSource });
  t.after(() => hub.close());

  const sub = await hub.subscribe({
    name: "graft/tap",
    filter: { tab: 5, kind: "ws", maxRing: 2, dropPolicy: "drop_newest" },
  });
  tapSource.emit({ tab: 5, kind: "ws", dir: "in", data: "one", eventId: "f1" });
  tapSource.emit({ tab: 5, kind: "ws", dir: "in", data: "one-dup", eventId: "f1" });
  tapSource.emit({ tab: 5, kind: "ws", dir: "in", data: "two", eventId: "f2" });
  tapSource.emit({ tab: 5, kind: "ws", dir: "in", data: "three", eventId: "f3" });
  for (let i = 0; i < 20 && sent.length < 2; i += 1) await wait(50);

  // One duplicate dropped silently by dedup; "three" dropped by drop_newest and reported as overflowed.
  assert.equal(sent.length, 2);
  assert.equal(sent[0].params.payload.source, "direct_event");
  assert.equal(sent[0].params.payload.eventId, "f1");
  assert.equal(sent[0].params.payload.data, "one");
  assert.equal(sent[0].params.payload.overflowed, true);
  assert.equal(sent[0].params.payload.dropped, 1);
  assert.equal(sent[1].params.payload.data, "two");

  assert.deepEqual(await hub.unsubscribe({ subscriptionId: sub.subscriptionId }), {
    unsubscribed: true,
  });
  const countAfter = sent.length;
  tapSource.emit({ tab: 5, kind: "ws", dir: "in", data: "four", eventId: "f4" });
  await wait(50);
  assert.equal(sent.length, countAfter);
});
