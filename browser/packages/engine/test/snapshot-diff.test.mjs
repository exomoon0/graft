import assert from "node:assert/strict";
import test from "node:test";
import { compareTree } from "../dist/native-browser-observation.js";

const node = (id, name, checked = false) => ({
  backendNodeId: id,
  role: "checkbox",
  name,
  checked,
});

test("a tree diff reports added, changed and removed nodes", () => {
  const key = "tab:diff-test";
  const first = compareTree(key, 1, [node(1, "one"), node(2, "two")]);
  assert.equal(first.reset, true);
  const second = compareTree(key, 1, [node(1, "one", true), node(3, "three")]);
  assert.deepEqual(second.changed, [1]);
  assert.deepEqual(second.removed, [2]);
  assert.deepEqual(second.added, [3]);
  const third = compareTree(key, 1, [node(1, "one", true), node(3, "three")]);
  assert.deepEqual(third, { added: [], removed: [], changed: [], unchanged: 2, lines: [] });
});

test("a tree diff prints compact +additions/-removals lines in snapshot order", () => {
  const key = "tab:diff-lines";
  const first = compareTree(key, 1, [node(1, "one"), node(2, "two")]);
  assert.deepEqual(first.lines, ['+ [1] checkbox "one"', '+ [2] checkbox "two"']);
  const second = compareTree(key, 1, [node(1, "uno", true), node(3, "three")]);
  assert.deepEqual(second.lines, [
    '- [1] checkbox "one"',
    '+ [1] checkbox "uno" checked=true',
    '+ [3] checkbox "three"',
    '- [2] checkbox "two"',
  ]);
});

test("a tree diff caps printed lines but keeps exact id lists", () => {
  const key = "tab:diff-cap";
  const many = Array.from({ length: 250 }, (_, index) => node(index + 1, `n${index}`));
  const first = compareTree(key, 1, many);
  assert.equal(first.added.length, 250);
  assert.equal(first.lines.length, 200);
  assert.equal(first.truncated, true);
});

test("a new document resets the diff", () => {
  const key = "tab:diff-reset";
  compareTree(key, 1, [node(1, "one")]);
  assert.equal(compareTree(key, 2, [node(1, "one")]).reset, true);
});
