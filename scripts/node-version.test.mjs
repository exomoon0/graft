// The Node minimum is one number with many mouths: engines fields, both one-line installers,
// setup.mjs and the staged npm manifest must all agree, or an old Node is waved through one
// door and refused at another.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  meetsMinimumNodeVersion,
  MIN_NODE_VERSION,
  nodeTooOldMessage,
  nodeVersionLabel,
  parseNodeVersion,
} from "./node-version.mjs";

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

test("the minimum is Node 22.19.0, compared part by part", () => {
  assert.deepEqual(MIN_NODE_VERSION, { major: 22, minor: 19, patch: 0 });
  assert.deepEqual(parseNodeVersion("v22.19.0"), { major: 22, minor: 19, patch: 0 });
  assert.deepEqual(parseNodeVersion("22.19"), { major: 22, minor: 19, patch: 0 });
  assert.equal(parseNodeVersion("not a version"), undefined);
  assert.equal(meetsMinimumNodeVersion("v21.99.0"), false);
  assert.equal(meetsMinimumNodeVersion("v22.18.9"), false);
  assert.equal(meetsMinimumNodeVersion("v22.19.0"), true);
  assert.equal(meetsMinimumNodeVersion("v22.20.1"), true);
  assert.equal(meetsMinimumNodeVersion("v24.0.0"), true);
  assert.equal(meetsMinimumNodeVersion("garbage"), false);
  assert.equal(meetsMinimumNodeVersion(undefined), false);
  assert.match(nodeTooOldMessage("v22.18.0"), /22\.19\.0 or newer \(found v22\.18\.0\)/);
  assert.equal(nodeVersionLabel(), "22.19.0");
});

test("every installer and manifest enforces the same minimum", () => {
  const label = nodeVersionLabel();
  const rootManifest = JSON.parse(read("package.json"));
  assert.equal(rootManifest.engines.node, `>=${label}`);
  for (const file of ["install.sh", "install.ps1"]) {
    const text = read(file);
    assert.ok(text.includes("22"), `${file} names the minimum major`);
    assert.ok(text.includes("19"), `${file} names the minimum minor`);
    assert.doesNotMatch(text, /22 or newer/, `${file} has no stale major-only wording`);
  }
  assert.match(read("install.sh"), /22\.19\.0 or newer/);
  assert.match(read("install.ps1"), /22\.19\.0 or newer/);
  // setup.mjs carries no numbers of its own: it enforces the shared check at startup.
  assert.match(read("scripts/setup.mjs"), /meetsMinimumNodeVersion\(process\.version\)/);
  assert.match(read("scripts/setup.mjs"), /node-version\.mjs/);
});
