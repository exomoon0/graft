import assert from "node:assert/strict";
import test from "node:test";
import { Scope, patternToRegex } from "../dist/url.js";

test("crawl include/exclude regexes are bounded and catastrophic patterns do not hang", () => {
  assert.throws(() => patternToRegex("re:" + "a".repeat(500)), /over 500 characters/);
  const scope = new Scope(["https://docs.example.test/"], {
    include: ["re:(a+)+b"],
  });
  const began = Date.now();
  assert.equal(
    scope.reject("https://docs.example.test/" + "a".repeat(30_000) + "!"),
    "not included",
  );
  assert.ok(Date.now() - began < 1500, `took ${Date.now() - began} ms`);
});
