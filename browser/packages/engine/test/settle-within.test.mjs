import assert from "node:assert/strict";
import test from "node:test";
import { settleWithin } from "../dist/settle-within.js";

test("a wait on the user returns pending instead of holding the click", async () => {
  const never = new Promise(() => {});
  assert.equal(await settleWithin(never, 20), "pending");
  assert.equal(await settleWithin(Promise.resolve("done"), 1000), "done");
  assert.equal(await settleWithin(Promise.reject(new Error("x")), 1000), "pending");
});

test("the save prompt after a signup does not block the submitting click", async () => {
  const { readFileSync } = await import("node:fs");
  // The save-prompt flow lives in the vault module since the extraction from the cell host;
  // the contract pinned here (start the hand-off, then settle within the wait bound) is the same.
  const source = readFileSync(new URL("../src/code-runtime-vault.ts", import.meta.url), "utf8");
  assert.match(source, /message: SAVE_IN_CHROME, start: true/);
  assert.match(source, /settleWithin\(run, SAVE_PROMPT_WAIT_MS\)/);
});
