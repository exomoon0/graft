// The durable client task journal: checked-action receipt integration, last verified/uncertain
// step preservation across restarts, secret-free redaction, and the zero-blind-replay guard.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteTaskJournalEntrySchema, CheckedActionReceiptSchema } from "@graft/protocol";
import {
  appendRemoteTaskEvent,
  assertRemoteReplayAllowed,
  readRemoteTaskJournal,
  remoteTaskJournalPath,
  remoteTaskState,
  replayStateForRemote,
} from "../dist/remote-task-journal.js";

const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-task-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const receipt = {
  effect: "unverifiable",
  outcome: "unknown",
  verification: "unknown",
  delta: "page text with token=topsecretvalue",
  documentEpoch: 7,
  next: "Inspect Bearer abcdefghijklmnop before retrying",
};
const postcondition = { kind: "text", selector: "#status", contains: "Saved" };
const step = {
  id: "submit-order",
  action: "submit",
  idempotent: false,
  status: "unverified",
  receipt,
  postcondition,
  at: "2026-12-18T10:00:00.000Z",
};

test("journal integrates PR #232 action receipts and preserves last step/uncertainty without secrets", async (t) => {
  const dir = await tempDir(t);
  await appendRemoteTaskEvent(
    {
      taskId: TASK_ID,
      kind: "tab.action",
      phase: "intent",
      remote: "vps",
      requestId: REQUEST_ID,
      host: "mac",
      profile: { id: "profile-a", name: "work" },
      summary: { tabs: 1, ok: false },
      liveTabs: [
        {
          host: "mac",
          profile: { id: "profile-a", name: "work" },
          tabId: 11,
          groupId: 5,
          groupTitle: "Secret Research",
          expected: { url: "https://example.com/private", origin: "https://example.com" },
        },
      ],
      liveGroups: [
        {
          host: "mac",
          profile: { id: "profile-a" },
          groupId: 5,
          title: "Secret Research",
          tabs: [],
        },
      ],
    },
    dir,
  );
  await appendRemoteTaskEvent(
    {
      taskId: TASK_ID,
      kind: "tab.action",
      phase: "outcome-unknown",
      remote: "vps",
      requestId: REQUEST_ID,
      host: "mac",
      error: "socket dropped with token=topsecretvalue",
      actionReceipt: receipt,
      lastVerifiedStep: step,
      uncertain: {
        outcome: "outcome-unknown",
        stepId: "submit-order",
        reason: "disconnect right after submit with token=topsecretvalue",
        receipt,
        postcondition,
        next: "inspect_postcondition",
        at: "2026-12-18T10:00:01.000Z",
      },
    },
    dir,
  );
  const path = remoteTaskJournalPath(dir);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const raw = await readFile(path, "utf8");
  for (const secret of [
    "topsecretvalue",
    "abcdefghijklmnop",
    "Secret Research",
    "https://example.com/private",
  ])
    assert.ok(!raw.includes(secret), `journal leaked ${secret}`);

  const entries = await readRemoteTaskJournal(20, dir);
  assert.equal(entries.length, 2);
  for (const entry of entries) RemoteTaskJournalEntrySchema.parse(entry);
  const last = entries[1];
  assert.equal(last.phase, "outcome-unknown");
  assert.equal(last.actionReceipt.documentEpoch, 7);
  assert.equal(last.actionReceipt.delta, undefined, "page-text delta is never stored");
  assert.equal(last.lastVerifiedStep.id, "submit-order");
  assert.equal(last.lastVerifiedStep.idempotent, false);
  assert.equal(last.uncertain.outcome, "outcome-unknown");
  assert.equal(last.uncertain.next, "inspect_postcondition");
  assert.deepEqual(last.uncertain.postcondition, postcondition);
  assert.equal(last.liveTabs, undefined, "intent live refs are stripped of titles and URLs");
  const [intent] = entries;
  assert.deepEqual(intent.liveTabs[0], {
    host: "mac",
    profile: { id: "profile-a", name: "work" },
    tabId: 11,
    groupId: 5,
  });
  assert.equal(intent.liveGroups[0].title, undefined);
});

test("restart reads the same uncertainty, blocks blind replay, and allows idempotent/checked retries", async (t) => {
  const dir = await tempDir(t);
  await appendRemoteTaskEvent(
    {
      taskId: TASK_ID,
      kind: "tab.action",
      phase: "outcome-unknown",
      remote: "vps",
      requestId: REQUEST_ID,
      actionReceipt: receipt,
      lastVerifiedStep: step,
      uncertain: {
        outcome: "outcome-unknown",
        stepId: "submit-order",
        reason: "disconnect after submit",
        next: "inspect_postcondition",
        postcondition,
      },
    },
    dir,
  );
  // A corrupt line and a foreign-version line are ignored, not fatal.
  await writeFile(remoteTaskJournalPath(dir), "{not json\n", { flag: "a" });
  const entries = await readRemoteTaskJournal(20, dir);
  assert.equal(entries.length, 1);
  const state = remoteTaskState(entries, { requestId: REQUEST_ID });
  assert.equal(state.phase, "outcome-unknown");
  assert.equal(state.lastVerifiedStep.id, "submit-order");
  assert.equal(state.uncertain.next, "inspect_postcondition");

  const replay = replayStateForRemote(entries, "vps");
  assert.equal(replay.blocked, true);
  assert.equal(replay.requestId, REQUEST_ID);
  assert.equal(replay.uncertain.next, "inspect_postcondition");
  assert.throws(
    () => assertRemoteReplayAllowed({ entries, remote: "vps" }),
    /OUTCOME_UNKNOWN: the previous write to vps/,
  );
  assert.throws(
    () =>
      assertRemoteReplayAllowed({
        entries,
        remote: "vps",
        requestId: "33333333-3333-4333-8333-333333333333",
      }),
    /Reuse --request-id/,
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowed({ entries, remote: "vps", requestId: REQUEST_ID }),
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowed({ entries, remote: "vps", outcomeChecked: true }),
  );
  assert.equal(replayStateForRemote(entries, "other-host").blocked, false);

  await appendRemoteTaskEvent(
    {
      taskId: TASK_ID,
      kind: "tab.action",
      phase: "result",
      remote: "vps",
      requestId: REQUEST_ID,
      summary: { ok: true },
      lastVerifiedStep: {
        ...step,
        status: "verified",
        receipt: { ...receipt, effect: "confirmed", verification: "satisfied" },
      },
    },
    dir,
  );
  const resolved = await readRemoteTaskJournal(20, dir);
  assert.equal(replayStateForRemote(resolved, "vps").blocked, false);
  assert.equal(remoteTaskState(resolved, { taskId: TASK_ID }).lastVerifiedStep.status, "verified");
});

test("action receipt schema is closed and rejects unknown verdicts", () => {
  assert.equal(CheckedActionReceiptSchema.safeParse(receipt).success, true);
  assert.equal(
    CheckedActionReceiptSchema.safeParse({ ...receipt, verification: "trust-me" }).success,
    false,
  );
  assert.equal(CheckedActionReceiptSchema.safeParse({ ...receipt, extra: true }).success, false);
});

test("a successful transport cannot reconcile an unobserved journal write", async (t) => {
  const dir = await tempDir(t);
  await appendRemoteTaskEvent(
    {
      taskId: TASK_ID,
      kind: "tab.action",
      phase: "result",
      remote: "vps",
      requestId: REQUEST_ID,
      summary: { ok: true },
      lastVerifiedStep: { ...step, status: "verified" },
    },
    dir,
  );
  const entries = await readRemoteTaskJournal(20, dir);
  assert.equal(replayStateForRemote(entries, "vps").blocked, true);
  assert.notEqual(
    remoteTaskState(entries, { requestId: REQUEST_ID }).lastVerifiedStep?.status,
    "verified",
  );
});
