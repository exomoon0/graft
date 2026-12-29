import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_TIMEOUT_OUTPUT_BYTES,
  collectCapturedScreenshots,
  utf8TailSlice,
} from "../dist/code-runtime-progress.js";

test("utf8TailSlice caps output without splitting multi-byte UTF-8 characters", () => {
  assert.equal(MAX_TIMEOUT_OUTPUT_BYTES, 8192);
  const repeated = "ab\u00e9\u20ac\ud83d\ude80"; // 1+1+2+3+4 = 11 bytes per unit
  const longText = repeated.repeat(10);
  for (let budget = 1; budget <= 20; budget++) {
    const sliced = utf8TailSlice(longText, budget);
    const bytes = Buffer.byteLength(sliced, "utf8");
    assert.ok(bytes <= budget, `expected <= ${budget} bytes, got ${bytes}`);
    assert.equal(
      sliced.includes("\uFFFD"),
      false,
      `unexpected replacement char for budget=${budget}`,
    );
  }
});

test("collectCapturedScreenshots extracts only valid screenshot steps", () => {
  const shots = collectCapturedScreenshots([
    { result: { kind: "semantic", text: "ok" } },
    {
      result: {
        kind: "screenshot",
        screenshotId: "s-1",
        dataBase64: "AAAA",
        mimeType: "image/png",
      },
    },
    { result: { kind: "screenshot", screenshotId: "missing-fields" } },
  ]);
  assert.deepEqual(shots, [
    {
      kind: "screenshot",
      screenshotId: "s-1",
      dataBase64: "AAAA",
      mimeType: "image/png",
    },
  ]);
});
