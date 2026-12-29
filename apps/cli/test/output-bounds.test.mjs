import test from "node:test";
import assert from "node:assert/strict";

import { capOutputString, parseMaxOutputFlag } from "../dist/output-bounds.js";

test("parseMaxOutputFlag handles both space and equals forms", () => {
  assert.deepEqual(parseMaxOutputFlag(["read", "https://example.com"]), {
    rest: ["read", "https://example.com"],
  });
  assert.deepEqual(parseMaxOutputFlag(["read", "--max-output", "1024", "https://example.com"]), {
    maxOutput: 1024,
    rest: ["read", "https://example.com"],
  });
  assert.deepEqual(parseMaxOutputFlag(["--max-output=512", "status"]), {
    maxOutput: 512,
    rest: ["status"],
  });
  assert.throws(() => parseMaxOutputFlag(["--max-output"]), /INVALID_INPUT/);
  assert.throws(() => parseMaxOutputFlag(["--max-output", "0"]), /INVALID_INPUT/);
  assert.throws(() => parseMaxOutputFlag(["--max-output=nope"]), /INVALID_INPUT/);
});

test("capOutputString leaves short strings untouched and avoids splitting surrogate pairs", () => {
  assert.deepEqual(capOutputString("hello", 10), {
    output: "hello",
    truncated: false,
    originalLength: 5,
  });
  const capped = capOutputString("😀😀😀", 3);
  assert.equal(capped.truncated, true);
  assert.equal(capped.originalLength, 6);
  assert.ok(!/[\uD800-\uDBFF]$/.test(capped.output.split("\n")[0]));
});
