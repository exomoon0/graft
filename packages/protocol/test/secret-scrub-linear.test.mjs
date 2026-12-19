import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { scrubSecretText, scrubSecrets } from "../dist/index.js";

// A Luhn-valid card and its dashed form redact; lookalikes pass through untouched.
test("valid card numbers redact and non-cards do not", () => {
  assert.equal(scrubSecretText("card 4111 1111 1111 1111 end"), "card <redacted> end");
  assert.equal(scrubSecretText("card 4111-1111-1111-1111 end"), "card <redacted> end");
  assert.equal(scrubSecretText("card 4111111111111111 end"), "card <redacted> end");
  // 16 digits, fails Luhn.
  assert.equal(scrubSecretText("id 4111 1111 1111 1112 end"), "id 4111 1111 1111 1112 end");
  // Too short, and a longer digit run that contains a valid prefix.
  assert.equal(scrubSecretText("n 4111 1111 1111"), "n 4111 1111 1111");
  assert.equal(
    scrubSecretText("n 41111111111111111111"),
    "n 41111111111111111111",
    "a 20-digit run is not a card sub-match",
  );
  // Word-adjacent digits are not at a boundary.
  assert.equal(scrubSecretText("x4111111111111111"), "x4111111111111111");
  assert.equal(scrubSecretText("4111111111111111x"), "4111111111111111x");
});

test("scrubbing stays linear on adversarial logs", () => {
  const digitFlood = "1 ".repeat(200_000);
  const noDigitCode = "code " + "a".repeat(300_000);
  const bearerFlood = "Bearer " + "a".repeat(300_000);
  const mixed = `${digitFlood}\n${noDigitCode}\n${bearerFlood}\ncard 4111 1111 1111 1111`;
  const started = performance.now();
  const scrubbed = scrubSecretText(mixed);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2_000, `scrub took ${Math.round(elapsed)}ms for ${mixed.length} chars`);
  assert.ok(scrubbed.includes("<redacted>"), "the real card still redacts");
  assert.ok(!scrubbed.includes("4111 1111"), "no card digits survive the flood");
});

test("deep scrubbing of a wide adversarial object stays correct", () => {
  const value = { note: "1 ".repeat(50_000), nested: [{ token: "abc12345" }] };
  const started = performance.now();
  const scrubbed = scrubSecrets(value);
  assert.ok(performance.now() - started < 2_000);
  assert.equal(scrubbed.nested[0].token, "<redacted>");
  assert.equal(scrubbed.note.length, value.note.length, "non-card digit runs pass through");
});

test("an exact /approvals link keeps its token while other token assignments still redact", () => {
  const url = "http://100.64.12.34:4781/approvals#token=abc123_XYZ";
  const line = `open ${url}, then retry; token=other-secret`;
  const scrubbed = scrubSecretText(line);
  assert.ok(scrubbed.includes(url), scrubbed);
  assert.ok(!scrubbed.includes("other-secret"), scrubbed);
});
