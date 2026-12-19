import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendEventLog, readEventLog } from "@graft/location";
import {
  recordAuthHandback,
  recordRoutineEvent,
  routineEventKind,
} from "../dist/routine-events.js";

test("a fired routine is logged with a monotonic cursor and scrubbed before disk", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-routine-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const routine = { routineId: "r1", title: "Price", sites: ["shop.test"], check: "price" };
  const first = await recordRoutineEvent(dir, routine, { price: 9, otp: "551234" });
  const second = await recordRoutineEvent(
    dir,
    { ...routine, webhook: { url: "https://hook.test" } },
    "your code is 482913",
  );
  assert.equal(first.cursor, 1);
  assert.equal(second.cursor, 2);
  assert.equal(first.kind, "watcher");
  assert.equal(second.kind, "webhook");
  const raw = JSON.stringify(await readEventLog(dir));
  assert.ok(!raw.includes("551234") && !raw.includes("482913"), raw);
  assert.equal(routineEventKind(routine), "watcher");
});

test("only a live listen filter makes a routine a listener, never a bare 'use listen' check", () => {
  const listening = {
    routineId: "r2",
    title: "Stock",
    sites: ["shop.test"],
    check: '"use listen";\nreturn false;',
  };
  assert.equal(routineEventKind({ ...listening, listen: null }), "watcher");
  assert.equal(routineEventKind({ ...listening, listen: { url: "/restock/" } }), "listener");
});

test("verified handback recovers the audience of the same durable request and browser", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-completed-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await appendEventLog(dir, {
    kind: "handoff",
    browserId: "profile-a",
    ownerPrincipal: "mcp:http:client:alice",
    routineId: "watch-a",
    site: "example.test",
    title: "Original",
    value: { id: "stable", password: "never-emit-from-old-request" },
    firedAt: new Date().toISOString(),
  });
  const wrong = await recordAuthHandback(dir, { requestId: "stable", browser: "profile-b" });
  assert.equal(wrong.ownerPrincipal, undefined);
  const related = await recordAuthHandback(dir, {
    requestId: "stable",
    browser: "profile-a",
    hostname: "example.test",
  });
  assert.equal(related.ownerPrincipal, "mcp:http:client:alice");
  assert.equal(related.routineId, "watch-a");
  assert.deepEqual(related.value, { requestId: "stable", status: "verified-signed-in" });
});
