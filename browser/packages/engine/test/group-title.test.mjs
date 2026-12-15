// The shared tab group's title is a zero-token state indicator computed in the extension:
// idle, one worker, parallel workers, or paused needing the human. Pure mapping, no Chrome.
import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome = { runtime: { id: "test" } };

const { sharedGroupTitleFor } = await import("../dist/native-browser-groups.js");

test("the shared group title follows the live state", () => {
  assert.equal(sharedGroupTitleFor("Graft", 0, false), "Graft");
  assert.equal(sharedGroupTitleFor("Graft", 1, false), "Graft · working");
  assert.equal(sharedGroupTitleFor("Graft", 2, false), "Graft · 2 active");
  assert.equal(sharedGroupTitleFor("Graft", 7, false), "Graft · 7 active");
});

test("needs-you outranks the worker count (approval pause or live hand-off)", () => {
  assert.equal(sharedGroupTitleFor("Graft", 0, true), "Graft · needs you");
  assert.equal(sharedGroupTitleFor("Graft", 1, true), "Graft · needs you");
  assert.equal(sharedGroupTitleFor("Graft", 4, true), "Graft · needs you");
});

test("the configured base name carries through every state", () => {
  assert.equal(sharedGroupTitleFor("Agent", 0, false), "Agent");
  assert.equal(sharedGroupTitleFor("Agent", 3, false), "Agent · 3 active");
});
