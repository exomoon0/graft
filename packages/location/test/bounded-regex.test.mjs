import assert from "node:assert/strict";
import test from "node:test";
import { patternMatches, validateTriggerPattern } from "../dist/trigger-match.js";

test("trigger regexes are capped at 500 characters and validated", () => {
  assert.equal(
    validateTriggerPattern("re:^https://example\\.test/"),
    "re:^https://example\\.test/",
  );
  assert.throws(
    () => validateTriggerPattern("re:" + "a".repeat(500)),
    /too long \(at most 500 characters\)/,
  );
  assert.throws(() => validateTriggerPattern("re:(["), /does not compile/);
});

test("a catastrophic trigger regex fails fast instead of hanging", () => {
  const began = Date.now();
  assert.equal(patternMatches("re:(a+)+b", "a".repeat(30_000) + "!"), false);
  assert.ok(Date.now() - began < 1500, `took ${Date.now() - began} ms`);
});
