// User and site patterns run bounded: over 500 characters, invalid or catastrophic shapes are
// refused or treated as no-match instead of stalling the worker.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PATTERN_LIMIT,
  boundedExec,
  boundedTest,
  compileBoundedRegex,
  isLinearPattern,
  validatePattern,
} from "../dist/bounded-regex.js";

test("over-long and invalid patterns are refused or no-match without hanging", () => {
  assert.equal(PATTERN_LIMIT, 500);
  assert.throws(
    () => validatePattern("a".repeat(501), "site rule"),
    /site rule pattern is over 500/,
  );
  assert.throws(() => validatePattern("[", "site rule"), /needs a valid regex/);
  assert.equal(boundedTest("a".repeat(501), "a".repeat(600)), false);
  assert.equal(boundedTest("a".repeat(500), "a".repeat(500)), true);
  assert.equal(boundedTest("[", "anything"), false);
  assert.equal(compileBoundedRegex("[", "i"), undefined);
  assert.deepEqual(boundedExec("(\\d+)-(\\d+)", "id 12-34"), ["12-34", "12", "34"]);
});

test("a catastrophic pattern is refused quickly", () => {
  const began = Date.now();
  const text = "a".repeat(60_000) + "!";
  assert.equal(boundedTest("(a+)+b", text, "", "site rule"), false);
  assert.equal(isLinearPattern("(a+)+b"), false);
  assert.ok(Date.now() - began < 100, `refused in ${Date.now() - began} ms, not stalled`);
  assert.equal(boundedExec("(a+)+b", text), undefined);
});

test("linear patterns and capture groups still work on a capped input", () => {
  assert.equal(boundedTest("^https://shop\\.test/", "https://shop.test/cart", "i"), true);
  assert.deepEqual(boundedExec("([0-9]{4})-([0-9]{2})", "id 2026-12"), ["2026-12", "2026", "12"]);
  assert.equal(boundedExec("(a+)+b", "a".repeat(100) + "b"), undefined);
});
