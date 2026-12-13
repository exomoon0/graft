import assert from "node:assert/strict";
import test from "node:test";
import { WaitRegistry, WAIT_HOOK_STAGES } from "../dist/index.js";

test("hook stages run in transform, check, claim, observe order", async () => {
  const registry = new WaitRegistry();
  const order = [];
  for (const stage of WAIT_HOOK_STAGES)
    registry.on(stage, (signal) => {
      order.push(`${stage}:${signal.outcome}`);
    });
  registry.on("transform", (signal) => `${signal.outcome}+transformed`);
  registry.open({ id: "w1", kind: "handoff", subjectId: "tab:1" });
  const waiting = registry.wait("w1");
  assert.equal(await registry.signal("w1", "raw"), true);
  const delivered = await waiting;
  assert.equal(delivered.outcome, "raw+transformed");
  assert.equal(delivered.record.kind, "handoff");
  assert.deepEqual(order, [
    "transform:raw",
    "check:raw+transformed",
    "claim:raw+transformed",
    "observe:raw+transformed",
  ]);
  assert.equal(registry.has("w1"), false, "a signaled wait leaves the table");
  assert.equal(await registry.signal("w1", "again"), false);
});

test("a check veto keeps the wait open for a later signal", async () => {
  const registry = new WaitRegistry();
  let veto = true;
  registry.on("check", () => (veto ? false : undefined));
  registry.open({ id: "w2", kind: "write-approval", subjectId: "cap_1" });
  assert.equal(await registry.signal("w2", "try"), false);
  assert.equal(registry.has("w2"), true);
  veto = false;
  assert.equal(await registry.signal("w2", "try"), true);
  assert.equal(registry.has("w2"), false);
});

test("a throwing transform or claim hook vetoes; a throwing observer does not un-deliver", async () => {
  const registry = new WaitRegistry();
  registry.on("transform", () => {
    throw new Error("bad transform");
  });
  registry.open({ id: "w3", kind: "watcher-trigger", subjectId: "r1" });
  assert.equal(await registry.signal("w3", "x"), false);
  assert.equal(registry.has("w3"), true);

  const clean = new WaitRegistry();
  clean.on("observe", () => {
    throw new Error("bad observer");
  });
  clean.open({ id: "w4", kind: "extension-ui", subjectId: "d1" });
  const waiting = clean.wait("w4");
  assert.equal(await clean.signal("w4", "answer"), true);
  assert.equal((await waiting).outcome, "answer");
});

test("wait rejects for unknown ids, aborts and timeouts, and leaves the record open", async () => {
  const registry = new WaitRegistry();
  await assert.rejects(registry.wait("nope"), /not waiting: nope/);
  registry.open({ id: "w5", kind: "thread-delivery", subjectId: "d1" });
  const controller = new globalThis.AbortController();
  const aborted = registry.wait("w5", { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, /aborted/);
  await assert.rejects(registry.wait("w5", { timeoutMs: 5 }), /timed out/);
  assert.equal(registry.has("w5"), true, "abort/timeout never settle the record");
  assert.equal(await registry.signal("w5", "done"), true);
});

test("close rejects awaiters without delivering and lists by kind", async () => {
  const registry = new WaitRegistry();
  registry.open({ id: "h1", kind: "handoff", subjectId: "t1" });
  registry.open({ id: "h2", kind: "handoff", subjectId: "t2" });
  registry.open({ id: "a1", kind: "write-approval", subjectId: "c1" });
  assert.deepEqual(
    registry.list("handoff").map((record) => record.id),
    ["h1", "h2"],
  );
  const waiting = registry.wait("h1");
  assert.equal(registry.close("h1", "expired"), true);
  await assert.rejects(waiting, /wait h1 expired/);
  assert.equal(registry.close("h1"), false);
  assert.equal(registry.open({ id: "h2", kind: "handoff", subjectId: "other" }).subjectId, "t2");
});
