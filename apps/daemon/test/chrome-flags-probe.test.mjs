import assert from "node:assert/strict";
import test from "node:test";
import { CHROME_FLAGS, chromeFlagsFor } from "@graft/protocol";
import {
  createChromeFlagsProbe,
  missingFromChromeCommandLines,
} from "../dist/chrome-flags-probe.js";

const EXPECTED = chromeFlagsFor(process.platform);
const WINDOWS_FLAG = "--disable-features=CalculateNativeWinOcclusion";

test("missingFromChromeCommandLines reports nothing when no Chrome process is observed", () => {
  assert.deepEqual(missingFromChromeCommandLines([]), []);
});

test("missingFromChromeCommandLines reports this platform's missing flags", () => {
  assert.deepEqual(missingFromChromeCommandLines(["google-chrome --profile-directory=Default"]), [
    ...EXPECTED,
  ]);
  assert.ok(!missingFromChromeCommandLines(["google-chrome"]).includes(WINDOWS_FLAG));
});

test("missingFromChromeCommandLines reports empty when Chrome carries all flags", () => {
  assert.deepEqual(missingFromChromeCommandLines([`google-chrome ${CHROME_FLAGS.join(" ")}`]), []);
});

test("createChromeFlagsProbe caches results and refreshes once stale", async () => {
  let clock = 1_000;
  let calls = 0;
  const responses = [
    ["google-chrome --profile-directory=Default"],
    [`google-chrome ${CHROME_FLAGS.join(" ")}`],
  ];
  const probe = createChromeFlagsProbe(
    async () => {
      calls += 1;
      return responses.shift() ?? [];
    },
    () => clock,
  );
  assert.deepEqual(await probe.refresh(), [...EXPECTED]);
  assert.deepEqual(probe.current(), [...EXPECTED]);
  assert.equal(calls, 1);

  clock += 31_000;
  // Stale current() returns last cached value immediately without blocking and triggers refresh.
  assert.deepEqual(probe.current(), [...EXPECTED]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 2);
  assert.deepEqual(probe.current(), []);
});
