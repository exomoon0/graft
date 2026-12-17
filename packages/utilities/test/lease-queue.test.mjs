import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeaseQueue } from "../dist/index.js";
function clockedQueue(options) {
  let counter = 0;
  const queue = new LeaseQueue({
    ...options,
    idFactory: () => `job-${++counter}`,
  });
  return { queue, nextId: () => `job-${counter + 1}` };
}
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "graft-utils-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("enqueue is idempotent for an active dedupe key", () => {
  const queue = new LeaseQueue({ path: ":memory:", idFactory: () => "job-1" });
  const first = queue.enqueue({ type: "drain", payload: { page: 1 }, dedupeKey: "drain:gem" });
  assert.equal(first.deduped, false);
  assert.equal(first.job.status, "queued");
  assert.deepEqual(first.job.payload, { page: 1 });
  const second = queue.enqueue({ type: "drain", payload: { page: 2 }, dedupeKey: "drain:gem" });
  assert.equal(second.deduped, true);
  assert.equal(second.job.id, first.job.id);
  assert.deepEqual(second.job.payload, { page: 1 });
  assert.equal(queue.stats().total, 1);
  queue.claim("worker-a");
  const third = queue.enqueue({ type: "drain", dedupeKey: "drain:gem" });
  assert.equal(third.deduped, true, "a running job also holds the dedupe key");
  queue.close();
});
test("dedupe key frees up after completion and failure to dead letter", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now, maxAttempts: 1 });
  const first = queue.enqueue({ type: "x", dedupeKey: "k", maxAttempts: 1 }).job;
  queue.claim("w");
  queue.complete(first.id, "w", "ok");
  const second = queue.enqueue({ type: "x", dedupeKey: "k", maxAttempts: 1 });
  assert.equal(second.deduped, false);
  assert.notEqual(second.job.id, first.id);
  const claimed = queue.claim("w");
  assert.equal(claimed?.id, second.job.id);
  const failed = queue.fail(second.job.id, "w", "nope");
  assert.equal(failed?.status, "dead_letter");
  const third = queue.enqueue({ type: "x", dedupeKey: "k", maxAttempts: 1 });
  assert.equal(third.deduped, false);
  queue.close();
});
test("claim honours priority, availability, and type filters", () => {
  let now = 1e3;
  const { queue } = clockedQueue({ clock: () => now });
  queue.enqueue({ type: "low", priority: 1 });
  queue.enqueue({ type: "high", priority: 9 });
  queue.enqueue({ type: "later", priority: 100, delayMs: 5e3 });
  assert.equal(queue.claim("w")?.type, "high");
  assert.equal(queue.claim("w")?.type, "low");
  assert.equal(queue.claim("w"), null, "delayed job is not available yet");
  now = 6e3;
  assert.equal(queue.claim("w")?.type, "later");
  assert.equal(queue.stats().availableNow, 0);
  queue.enqueue({ type: "alpha" });
  queue.enqueue({ type: "beta" });
  assert.equal(queue.claim("w", { types: ["beta"] })?.type, "beta");
  assert.equal(queue.claim("w", { types: ["ghost"] }), null);
  assert.equal(queue.claim("w")?.type, "alpha");
  queue.close();
});
test("claim reclaims an expired lease from a crashed worker", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now });
  const enqueued = queue.enqueue({ type: "keepalive" }).job;
  const first = queue.claim("worker-a", { leaseMs: 1e3 });
  assert.equal(first?.id, enqueued.id);
  assert.equal(first?.workerId, "worker-a");
  assert.equal(first?.attempts, 1);
  assert.equal(first?.leaseUntil, 1e3);
  now = 1500;
  assert.equal(queue.stats().expiredLeases, 1);
  const reclaimed = queue.claim("worker-b", { leaseMs: 1e3 });
  assert.equal(reclaimed?.id, enqueued.id);
  assert.equal(reclaimed?.workerId, "worker-b");
  assert.equal(reclaimed?.attempts, 2, "a reclaim counts as another attempt");
  assert.equal(queue.stats().expiredLeases, 0);
  queue.close();
});
test("expired leases dead-letter once attempts are exhausted", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now, maxAttempts: 1 });
  queue.enqueue({ type: "once", maxAttempts: 1 });
  queue.claim("w", { leaseMs: 10 });
  now = 11;
  const reclaim = queue.reclaimExpired();
  assert.deepEqual(reclaim, { requeued: 0, deadLettered: 1 });
  const stats = queue.stats();
  assert.equal(stats.deadLetter, 1);
  assert.equal(stats.running, 0);
  assert.equal(queue.claim("w"), null);
  queue.close();
});
test("heartbeat extends the lease only for the owning worker", () => {
  let now = 5e3;
  const { queue } = clockedQueue({ clock: () => now });
  const job = queue.enqueue({ type: "x" }).job;
  queue.claim("owner", { leaseMs: 1e3 });
  assert.deepEqual(queue.heartbeat(job.id, "owner", 1e3), {
    jobId: job.id,
    extended: true,
    leaseUntil: 7e3,
  });
  now = 6e3;
  assert.equal(queue.heartbeat(job.id, "owner", 500).leaseUntil, 7500);
  const stranger = queue.heartbeat(job.id, "stranger", 5e3);
  assert.equal(stranger.extended, false);
  assert.equal(stranger.leaseUntil, 7500);
  assert.equal(queue.heartbeat("missing", "owner", 1e3).extended, false);
  queue.close();
});
test("complete and fail only accept the current owner", () => {
  const queue = new LeaseQueue({ path: ":memory:", idFactory: () => "job-1" });
  const job = queue.enqueue({ type: "x" }).job;
  queue.claim("owner");
  assert.equal(queue.complete(job.id, "stranger", "nope"), null);
  assert.equal(queue.fail(job.id, "stranger", "nope"), null);
  const completed = queue.complete(job.id, "owner", { rows: 12 });
  assert.equal(completed?.status, "completed");
  assert.deepEqual(completed?.result, { rows: 12 });
  assert.equal(completed?.workerId, null);
  assert.equal(completed?.leaseUntil, null);
  assert.equal(completed?.finishedAt !== null, true);
  assert.equal(queue.complete(job.id, "owner"), null, "second completion is a no-op");
  assert.equal(queue.fail(job.id, "owner", "late"), null);
  queue.close();
});
test("fail retries with exponential backoff and eventually dead-letters", () => {
  let now = 0;
  const { queue } = clockedQueue({
    clock: () => now,
    retryBaseMs: 100,
    retryMaxMs: 250,
    maxAttempts: 3,
  });
  assert.equal(queue.backoffMs(1), 100);
  assert.equal(queue.backoffMs(2), 200);
  assert.equal(queue.backoffMs(3), 250);
  assert.equal(queue.backoffMs(9), 250);
  const job = queue.enqueue({ type: "flaky" }).job;
  let claimed = queue.claim("w", { leaseMs: 1e3 });
  assert.equal(claimed?.attempts, 1);
  let failed = queue.fail(job.id, "w", new Error("temporary"), {});
  assert.equal(failed?.status, "queued");
  assert.equal(failed?.error, "temporary");
  assert.equal(failed?.availableAt, 100);
  assert.equal(queue.claim("w"), null, "backoff delays the retry");
  now = 100;
  claimed = queue.claim("w", { leaseMs: 1e3 });
  assert.equal(claimed?.attempts, 2);
  failed = queue.fail(job.id, "w", "still failing");
  assert.equal(failed?.availableAt, 300);
  now = 300;
  claimed = queue.claim("w", { leaseMs: 1e3 });
  assert.equal(claimed?.attempts, 3);
  failed = queue.fail(job.id, "w", "final failure");
  assert.equal(failed?.status, "dead_letter");
  assert.equal(failed?.error, "final failure");
  assert.equal(failed?.finishedAt, 300);
  assert.equal(queue.claim("w"), null);
  queue.close();
});
test("fail accepts an explicit retry delay override", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now, retryBaseMs: 1e4 });
  const job = queue.enqueue({ type: "x" }).job;
  queue.claim("w");
  const failed = queue.fail(job.id, "w", "rate limited", { retryDelayMs: 42 });
  assert.equal(failed?.availableAt, 42);
  queue.close();
});
test("dead-lettered jobs can be requeued with a fresh attempt budget", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now, maxAttempts: 1 });
  const job = queue.enqueue({ type: "x", maxAttempts: 1 }).job;
  queue.claim("w");
  queue.fail(job.id, "w", "boom");
  assert.equal(queue.get(job.id)?.status, "dead_letter");
  const requeued = queue.requeueDeadLetter(job.id);
  assert.equal(requeued?.status, "queued");
  assert.equal(requeued?.attempts, 0);
  assert.equal(requeued?.error, null);
  assert.equal(queue.requeueDeadLetter(job.id), null, "only dead letters requeue");
  queue.close();
});
test("stats and list reflect the queue contents", () => {
  let now = 1e3;
  const { queue } = clockedQueue({ clock: () => now });
  const a = queue.enqueue({ type: "a" }).job;
  const b = queue.enqueue({ type: "b" }).job;
  queue.enqueue({ type: "c", delayMs: 500 });
  queue.claim("w");
  now = 1200;
  let stats = queue.stats();
  assert.equal(stats.total, 3);
  assert.equal(stats.running, 1);
  assert.equal(stats.queued, 2);
  assert.equal(stats.availableNow, 1);
  assert.equal(stats.oldestQueuedAgeMs, 200);
  now = 2e3;
  const claimed = queue.claim("w");
  assert.ok(claimed);
  queue.complete(claimed?.id ?? "", "w");
  stats = queue.stats();
  assert.equal(stats.completed, 1);
  assert.deepEqual(
    queue.list({ status: "completed" }).map((job) => job.id),
    [claimed?.id],
  );
  assert.deepEqual(
    queue.list({ type: "b" }).map((job) => job.id),
    [b.id],
  );
  assert.deepEqual(
    queue.list({ limit: 1 }).map((job) => job.id),
    [a.id],
  );
  queue.close();
});
test("purgeCompleted removes only finished jobs older than the cutoff", () => {
  let now = 0;
  const { queue } = clockedQueue({ clock: () => now });
  const done = queue.enqueue({ type: "a" }).job;
  queue.claim("w");
  queue.complete(done.id, "w");
  now = 8e3;
  const fresh = queue.enqueue({ type: "b" }).job;
  queue.claim("w");
  queue.complete(fresh.id, "w");
  const waiting = queue.enqueue({ type: "c" }).job;
  now = 1e4;
  assert.equal(queue.purgeCompleted(5e3), 1);
  assert.equal(queue.get(done.id), null);
  assert.ok(queue.get(fresh.id));
  assert.equal(queue.purgeCompleted(0), 1);
  assert.equal(queue.get(fresh.id), null);
  assert.deepEqual(
    queue.list({ status: "queued" }).map((job) => job.id),
    [waiting.id],
  );
  queue.close();
});
test("the queue survives a close and reopen with permissions intact", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "state", "jobs.sqlite");
  let now = 0;
  let counter = 0;
  const first = new LeaseQueue({
    path,
    clock: () => now,
    idFactory: () => `job-${++counter}`,
  });
  const job = first.enqueue({ type: "durable", payload: { value: 7 } }).job;
  first.claim("w", { leaseMs: 6e4 });
  first.close();
  assert.equal(statSync(path).mode & 511, 384);
  assert.equal(statSync(join(dir, "state")).mode & 511, 448);
  const second = new LeaseQueue({ path, clock: () => now, idFactory: () => `job-${++counter}` });
  const recovered = second.get(job.id);
  assert.equal(recovered?.status, "running");
  assert.deepEqual(recovered?.payload, { value: 7 });
  now = 60001;
  assert.equal(second.claim("w2")?.id, job.id);
  assert.equal(second.complete(job.id, "w2", "done")?.status, "completed");
  second.close();
});
test("enqueue validates the job type and unknown jobs read as null", () => {
  const queue = new LeaseQueue({ path: ":memory:" });
  assert.throws(() => queue.enqueue({ type: "" }), /non-empty job type/);
  assert.equal(queue.get("missing"), null);
  assert.throws(() => queue.claim(""), /worker id/);
  queue.close();
});
test("maintenance runs against the queue database", (t) => {
  const dir = tempDir(t);
  const queue = new LeaseQueue({ path: join(dir, "jobs.sqlite") });
  for (let index = 0; index < 20; index += 1) queue.enqueue({ type: `t${index}` });
  const report = queue.maintenance({ checkpointMode: "TRUNCATE" });
  assert.equal(report.integrityOk, true);
  assert.equal(report.checkpointMode, "TRUNCATE");
  assert.ok(report.pageCount > 0);
  queue.close();
  assert.equal(existsSync(join(dir, "jobs.sqlite")), true);
});
