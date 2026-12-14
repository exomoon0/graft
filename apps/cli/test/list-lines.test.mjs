import assert from "node:assert/strict";
import test from "node:test";
import { failingLine, routineLine } from "../dist/list-lines.js";

test("automation list shows the last run and its error", () => {
  const line = routineLine({
    routineId: "r1",
    title: "Top posts",
    enabled: true,
    chatId: "c1",
    lastRun: { state: "failed", at: "2026-11-30T17:55:00Z", error: "CHECK_FAILED: SITE_UNKNOWN" },
  });
  assert.match(line, /last failed 2026-11-30T17:55:00Z: CHECK_FAILED: SITE_UNKNOWN/);
  assert.match(
    routineLine({ routineId: "r1", runId: "x", queuedAt: "2026-11-30T18:00:00Z" }),
    /^Queued r1: run x/,
  );
});

test("attention names a failing automation and how to rerun it", () => {
  const line = failingLine({
    routineId: "r1",
    title: "MMT fare",
    lastRun: { state: "failed", at: "t", error: "CHECK_FAILED: TIMEOUT" },
  });
  assert.match(line, /automation "MMT fare" failed: CHECK_FAILED: TIMEOUT/);
  assert.match(line, /graft automation run r1$/);
});
