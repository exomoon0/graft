// P0.1 durable per-operation execution journal: every acceptance scenario for the state index
// (prepared -> dispatched -> confirmed | failed_before_dispatch | outcome_unknown | reconciled),
// separate from the append-only history and fail-closed on persistence failure.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendRemoteTaskEvent,
  assertRemoteReplayAllowedIndex,
  completeRemoteTask,
  findRemoteTaskOperation,
  markRemoteTaskDispatched,
  prepareRemoteTask,
  priorVerifiedStepForTask,
  readRemoteTaskIndex,
  readRemoteTaskJournal,
  reconcileRemoteTasks,
  remoteTaskIndexPath,
  remoteTaskJournalPath,
  replayStateForRemoteIndex,
} from "../dist/remote-task-journal.js";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-task-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function event(overrides = {}) {
  return {
    taskId: randomUUID(),
    kind: "tab.send",
    phase: "intent",
    remote: "vps",
    requestId: randomUUID(),
    host: "mac",
    summary: { tabs: 1 },
    ...overrides,
  };
}

test("two simultaneous tasks keep separate durable states and one success never unblocks another", async (t) => {
  const dir = await tempDir(t);
  const taskA = event({ remote: "vps" });
  const taskB = event({ remote: "vps" });
  await Promise.all([
    prepareRemoteTask(taskA, dir).then(() => markRemoteTaskDispatched(taskA, dir)),
    prepareRemoteTask(taskB, dir).then(() => markRemoteTaskDispatched(taskB, dir)),
  ]);
  let index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[taskA.requestId].state, "dispatched");
  assert.equal(index.operations[taskB.requestId].state, "dispatched");
  await Promise.all([
    completeRemoteTask(
      { ...taskA, phase: "outcome-unknown", error: "socket dropped" },
      "outcome_unknown",
      dir,
    ),
    completeRemoteTask({ ...taskB, phase: "result", summary: { ok: true } }, "confirmed", dir),
  ]);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[taskA.requestId].state, "outcome_unknown");
  assert.equal(index.operations[taskB.requestId].state, "confirmed");
  const state = replayStateForRemoteIndex(index, "vps");
  assert.equal(state.blocked, true);
  assert.equal(state.requestId, taskA.requestId);
  assert.throws(
    () => assertRemoteReplayAllowedIndex({ index, remote: "vps", requestId: randomUUID() }),
    /OUTCOME_UNKNOWN: the previous write to vps/,
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowedIndex({ index, remote: "vps", requestId: taskA.requestId }),
  );
  assert.equal(replayStateForRemoteIndex(index, "laptop").blocked, false);
});

test("one uncertain operation plus 500 later successes still blocks, beyond the old 200-line read cap", async (t) => {
  const dir = await tempDir(t);
  const uncertain = event({ remote: "vps" });
  await prepareRemoteTask(uncertain, dir);
  await markRemoteTaskDispatched(uncertain, dir);
  await completeRemoteTask(
    { ...uncertain, phase: "outcome-unknown", error: "socket dropped" },
    "outcome_unknown",
    dir,
  );
  for (let index = 0; index < 500; index += 1) {
    const success = event({ remote: "vps" });
    await prepareRemoteTask(success, dir);
    await completeRemoteTask(
      { ...success, phase: "result", summary: { ok: true } },
      "confirmed",
      dir,
    );
  }
  const recentHistory = await readRemoteTaskJournal(200, dir);
  assert.equal(recentHistory.length, 200);
  assert.ok(!recentHistory.some((entry) => entry.requestId === uncertain.requestId));
  const index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[uncertain.requestId].state, "outcome_unknown");
  const state = replayStateForRemoteIndex(index, "vps");
  assert.equal(state.blocked, true);
  assert.equal(state.requestId, uncertain.requestId);
  assert.throws(() => assertRemoteReplayAllowedIndex({ index, remote: "vps" }), /OUTCOME_UNKNOWN/);
});

test("crash after dispatch or after intent blocks a new write until reconciled", async (t) => {
  const dir = await tempDir(t);
  const dispatched = event({ remote: "vps" });
  await prepareRemoteTask(dispatched, dir);
  await markRemoteTaskDispatched(dispatched, dir);
  let index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[dispatched.requestId].state, "dispatched");
  assert.throws(() => assertRemoteReplayAllowedIndex({ index, remote: "vps" }), /OUTCOME_UNKNOWN/);
  await reconcileRemoteTasks("vps", dir, "human inspected the remote browser");
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[dispatched.requestId].state, "reconciled");
  assert.equal(replayStateForRemoteIndex(index, "vps").blocked, false);

  const prepared = event({ remote: "laptop" });
  await prepareRemoteTask(prepared, dir);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[prepared.requestId].state, "prepared");
  assert.equal(replayStateForRemoteIndex(index, "laptop").blocked, true);
});

test("daemon crash outcome-unknown survives restart and reconciles by checked retry or same receipt id", async (t) => {
  const dir = await tempDir(t);
  const op = event({ remote: "vps" });
  const postcondition = { kind: "text", selector: "#status", contains: "Saved" };
  const step = {
    id: "submit-order",
    action: "submit",
    idempotent: false,
    status: "unverified",
    postcondition,
  };
  await prepareRemoteTask(op, dir);
  await markRemoteTaskDispatched(op, dir);
  await completeRemoteTask(
    {
      ...op,
      phase: "outcome-unknown",
      error: "daemon crashed after dispatch",
      lastVerifiedStep: step,
      uncertain: {
        outcome: "outcome-unknown",
        stepId: "submit-order",
        reason: "daemon crashed after dispatch",
        postcondition,
        next: "inspect_postcondition",
      },
    },
    "outcome_unknown",
    dir,
  );
  let index = await readRemoteTaskIndex(dir);
  const replay = replayStateForRemoteIndex(index, "vps");
  assert.equal(replay.blocked, true);
  assert.equal(replay.lastVerifiedStep.id, "submit-order");
  assert.equal(replay.uncertain.next, "inspect_postcondition");
  assert.throws(
    () => assertRemoteReplayAllowedIndex({ index, remote: "vps" }),
    /inspect the postcondition first/,
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowedIndex({ index, remote: "vps", outcomeChecked: true }),
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowedIndex({ index, remote: "vps", requestId: op.requestId }),
  );
  await completeRemoteTask({ ...op, phase: "result", summary: { ok: true } }, "confirmed", dir);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[op.requestId].state, "confirmed");
  assert.equal(replayStateForRemoteIndex(index, "vps").blocked, false);
});

test("journal persistence failure fails closed instead of swallowing the error", async (t) => {
  const dir = await tempDir(t);
  const blocker = join(dir, "not-a-directory");
  await writeFile(blocker, "file blocks mkdir", { mode: 0o600 });
  await assert.rejects(() => prepareRemoteTask(event(), blocker), /JOURNAL_UNAVAILABLE/);

  const indexAsDir = join(dir, "remote-task-index.json");
  await mkdir(indexAsDir, { recursive: true });
  await assert.rejects(
    () => readRemoteTaskIndex(dir),
    /JOURNAL_UNAVAILABLE|REMOTE_TASK_INDEX_CORRUPT/,
  );
  await assert.rejects(
    () => prepareRemoteTask(event(), dir),
    /JOURNAL_UNAVAILABLE|REMOTE_TASK_INDEX_CORRUPT/,
  );
});

test("a corrupt final history entry is ignored while a corrupt index fails closed", async (t) => {
  const dir = await tempDir(t);
  const op = event({ remote: "vps" });
  await prepareRemoteTask(op, dir);
  await completeRemoteTask({ ...op, phase: "result", summary: { ok: true } }, "confirmed", dir);
  await appendFile(remoteTaskJournalPath(dir), '{"version":1,"truncated":\n', { mode: 0o600 });
  const entries = await readRemoteTaskJournal(20, dir);
  assert.equal(entries.at(-1).phase, "result");
  let index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[op.requestId].state, "confirmed");
  assert.equal(replayStateForRemoteIndex(index, "vps").blocked, false);
  const next = event({ remote: "vps" });
  await prepareRemoteTask(next, dir);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[next.requestId].state, "prepared");

  await writeFile(remoteTaskIndexPath(dir), "{not-json", { mode: 0o600 });
  await assert.rejects(() => readRemoteTaskIndex(dir), /REMOTE_TASK_INDEX_CORRUPT/);
  await assert.rejects(() => prepareRemoteTask(event(), dir), /REMOTE_TASK_INDEX_CORRUPT/);
});

test("repeated receipt query after restart finds the confirmed operation and preserves its task", async (t) => {
  const dir = await tempDir(t);
  const op = event({ remote: "vps" });
  const step = {
    id: "open-tabs",
    action: "write",
    idempotent: true,
    status: "verified",
  };
  await prepareRemoteTask(op, dir);
  await markRemoteTaskDispatched(op, dir);
  await completeRemoteTask(
    {
      ...op,
      phase: "result",
      summary: { ok: true },
      lastVerifiedStep: step,
      receiptStatus: "verified",
    },
    "confirmed",
    dir,
  );
  // A new process reads the same index from disk.
  const index = await readRemoteTaskIndex(dir);
  const found = findRemoteTaskOperation(index, op.requestId);
  assert.equal(found.state, "confirmed");
  assert.equal(found.taskId, op.taskId);
  assert.equal(found.receiptStatus, "verified");
  assert.equal(priorVerifiedStepForTask(index, op.taskId).id, "open-tabs");
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowedIndex({ index, remote: "vps", requestId: op.requestId }),
  );
  // Replaying the same id keeps the same task id and state.
  await prepareRemoteTask({ ...op, phase: "intent" }, dir);
  await completeRemoteTask(
    {
      ...op,
      phase: "result",
      summary: { ok: true },
      lastVerifiedStep: step,
      receiptStatus: "verified",
    },
    "confirmed",
    dir,
  );
  const after = await readRemoteTaskIndex(dir);
  assert.equal(after.operations[op.requestId].taskId, op.taskId);
  assert.equal(after.operations[op.requestId].state, "confirmed");
  const raw = await readFile(remoteTaskIndexPath(dir), "utf8");
  assert.ok(!raw.includes("secret"));
});

test("legacy append API still maps phases onto the durable state index", async (t) => {
  const dir = await tempDir(t);
  const op = event({ remote: "vps" });
  await appendRemoteTaskEvent({ ...op, phase: "intent" }, dir);
  let index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[op.requestId].state, "prepared");
  await appendRemoteTaskEvent({ ...op, phase: "outcome-unknown", error: "drop" }, dir);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[op.requestId].state, "outcome_unknown");
  await appendRemoteTaskEvent({ ...op, phase: "result", summary: { ok: false } }, dir);
  index = await readRemoteTaskIndex(dir);
  assert.equal(index.operations[op.requestId].state, "failed_before_dispatch");
  assert.equal(replayStateForRemoteIndex(index, "vps").blocked, false);
});
