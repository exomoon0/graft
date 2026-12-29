import assert from "node:assert/strict";
import test from "node:test";
import { checkFillPrecondition } from "../dist/form-preconditions.js";
import {
  compareReadBack,
  isValidCalendarDate,
  isValidCalendarDateTime,
  needsRangeKeyupCommit,
  planContentEditableEdit,
  resolveCheckableFace,
} from "../dist/form-resilience.js";

test("isValidCalendarDate validates real calendar dates and leap years", () => {
  assert.equal(isValidCalendarDate("2024-02-29"), true);
  assert.equal(isValidCalendarDate("2025-02-29"), false);
  assert.equal(isValidCalendarDate("2026-02-30"), false);
  assert.equal(isValidCalendarDate("2026-12-31"), true);
  assert.equal(isValidCalendarDate("2026-04-31"), false);
  assert.equal(isValidCalendarDate("not-a-date"), false);
});

test("isValidCalendarDateTime validates date and time together", () => {
  assert.equal(isValidCalendarDateTime("2024-02-29T14:30"), true);
  assert.equal(isValidCalendarDateTime("2025-02-29T14:30:00"), false);
  assert.equal(isValidCalendarDateTime("2026-06-15T25:00"), false);
});

test("checkFillPrecondition rejects impossible calendar dates as malformed_value", () => {
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "date" }, "2026-02-30"),
    "malformed_value",
  );
  assert.equal(checkFillPrecondition({ tag: "input", type: "date" }, "2024-02-29"), undefined);
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "datetime-local" }, "2025-02-29T10:00"),
    "malformed_value",
  );
});

test("compareReadBack distinguishes freeText and structured matching", () => {
  assert.equal(
    compareReadBack("  Hello   World ", "hello world", { freeText: true }).matched,
    true,
  );
  assert.equal(compareReadBack("Hello   World", "hello world", { freeText: false }).matched, false);
  assert.equal(compareReadBack("SKU-123", "SKU-123").matched, true);
  const diff = compareReadBack("SKU-123", "SKU-124");
  assert.equal(diff.matched, false);
  assert.equal(diff.mode, "structured");
});

test("resolveCheckableFace routes own-drawn hidden checkbox/radio inputs", () => {
  assert.equal(resolveCheckableFace({ tag: "input", type: "checkbox", visible: true }), "native");
  assert.equal(
    resolveCheckableFace({
      tag: "input",
      type: "radio",
      visible: false,
      visuallyHidden: true,
      hasLabelFace: true,
    }),
    "label_face",
  );
  assert.equal(
    resolveCheckableFace({
      tag: "input",
      type: "checkbox",
      visible: true,
      visuallyHidden: true,
      hasVisualSibling: true,
    }),
    "sibling_face",
  );
  assert.equal(resolveCheckableFace({ tag: "div", visible: true }), "not_checkable");
});

test("needsRangeKeyupCommit matches only input[type=range]", () => {
  assert.equal(needsRangeKeyupCommit("input", "range"), true);
  assert.equal(needsRangeKeyupCommit("INPUT", "RANGE"), true);
  assert.equal(needsRangeKeyupCommit("input", "text"), false);
});

test("planContentEditableEdit produces deterministic minimal steps", () => {
  assert.deepEqual(
    planContentEditableEdit({ isContentEditable: false, currentText: "a", nextText: "b" }).steps,
    [],
  );
  assert.deepEqual(
    planContentEditableEdit({ isContentEditable: true, currentText: "same", nextText: "same" })
      .steps,
    ["verify"],
  );
  assert.deepEqual(
    planContentEditableEdit({
      isContentEditable: true,
      currentText: "",
      nextText: "hi",
      hasFocus: true,
    }).steps,
    ["insert_text", "verify"],
  );
  assert.deepEqual(
    planContentEditableEdit({
      isContentEditable: true,
      currentText: "old",
      nextText: "new",
      hasFocus: false,
    }).steps,
    ["focus", "select_all", "delete_selection", "insert_text", "verify"],
  );
});
