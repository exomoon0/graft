import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPreClipQuery,
  composeTransformChain,
  parseScopedQuery,
  projectPoint,
  projectRect,
} from "../dist/observe/scoped-query.js";
import { resolveKeyLayoutEntry } from "../dist/native-browser-key-layouts.js";

test("parseScopedQuery splits iframe >>, shadow >>>, and trailing | filter", () => {
  const parsed = parseScopedQuery("iframe#app >> x-card >>> table | Invoice #42");
  assert.deepEqual(parsed.segments, [
    { combinator: "root", selector: "iframe#app" },
    { combinator: "iframe", selector: "x-card" },
    { combinator: "shadow", selector: "table" },
  ]);
  assert.equal(parsed.preClipQuery, "Invoice #42");
});

test("parseScopedQuery ignores pipe characters inside quoted attribute selectors", () => {
  const parsed = parseScopedQuery('button[data-label="A|B"] | Target');
  assert.deepEqual(parsed.segments, [{ combinator: "root", selector: 'button[data-label="A|B"]' }]);
  assert.equal(parsed.preClipQuery, "Target");
});

test("applyPreClipQuery filters before clipping so late matches survive", () => {
  const rows = ["row 0", "row 1", "row 2", "row 3", "needle target", "row 5"];
  const result = applyPreClipQuery(rows, "needle", 2, (row) => row);
  assert.deepEqual(result.items, ["needle target"]);
  assert.equal(result.totalMatched, 1);
  assert.equal(result.clipped, false);
});

test("composeTransformChain propagates scale and translation across nested frames", () => {
  const outer = { a: 2, b: 0, c: 0, d: 2, e: 100, f: 50 };
  const inner = { a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 };
  const composed = composeTransformChain([outer, inner]);
  assert.deepEqual(projectPoint(composed, { x: 5, y: 5 }), { x: 130, y: 100 });
  assert.deepEqual(projectRect(composed, { x: 0, y: 0, width: 10, height: 20 }), {
    x: 120,
    y: 90,
    width: 20,
    height: 40,
  });
});

test("resolveKeyLayoutEntry maps Cyrillic and Greek characters with Shift state", () => {
  assert.deepEqual(resolveKeyLayoutEntry("\u0430", "cyrillic"), {
    key: "\u0430",
    code: "KeyF",
    windowsVirtualKeyCode: 70,
  });
  assert.deepEqual(resolveKeyLayoutEntry("\u0410", "cyrillic"), {
    key: "\u0410",
    code: "KeyF",
    windowsVirtualKeyCode: 70,
    shift: true,
  });
  assert.deepEqual(resolveKeyLayoutEntry("\u03b1", "greek"), {
    key: "\u03b1",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
  });
  assert.deepEqual(resolveKeyLayoutEntry("\u03a9", "greek"), {
    key: "\u03a9",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
    shift: true,
  });
  assert.equal(resolveKeyLayoutEntry("a", "cyrillic"), undefined);
});
