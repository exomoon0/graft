import assert from "node:assert/strict";
import test from "node:test";
import { unwrapContentBoundary } from "@browserkit/protocol";
import {
  FORM_PRECONDITION_CODES,
  checkCheckPrecondition,
  checkFillPrecondition,
  checkSelectPrecondition,
  createFormPreconditionError,
} from "../dist/form-preconditions.js";

test("exposes all 6 narrow form precondition codes", () => {
  assert.deepEqual(FORM_PRECONDITION_CODES, [
    "not_editable",
    "read_only",
    "not_checkable",
    "option_not_found",
    "not_multiple",
    "malformed_value",
  ]);
});

test("checkFillPrecondition classifies read_only, not_editable, and malformed_value", () => {
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "text", readOnly: true }, "a"),
    "read_only",
  );
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "text", ariaReadOnly: "true" }, "a"),
    "read_only",
  );
  assert.equal(checkFillPrecondition({ tag: "select" }, "a"), "not_editable");
  assert.equal(checkFillPrecondition({ tag: "button" }, "a"), "not_editable");
  assert.equal(checkFillPrecondition({ tag: "input", type: "checkbox" }, "true"), "not_editable");
  assert.equal(checkFillPrecondition({ tag: "input", type: "number" }, "abc"), "malformed_value");
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "date" }, "2026-99-01"),
    "malformed_value",
  );
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "email" }, "not-an-email"),
    "malformed_value",
  );
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "url" }, "javascript:alert(1)"),
    "malformed_value",
  );

  // Valid cases pass through unchanged
  assert.equal(checkFillPrecondition({ tag: "input", type: "text" }, "hello"), undefined);
  assert.equal(checkFillPrecondition({ tag: "input", type: "number" }, "42.5"), undefined);
  assert.equal(checkFillPrecondition({ tag: "input", type: "date" }, "2026-12-28"), undefined);
  assert.equal(checkFillPrecondition({ tag: "input", type: "email" }, "a@b.co"), undefined);
  assert.equal(
    checkFillPrecondition({ tag: "input", type: "url" }, "https://example.com"),
    undefined,
  );
  assert.equal(checkFillPrecondition({ tag: "div", contentEditable: true }, "note"), undefined);
});

test("checkCheckPrecondition classifies not_checkable", () => {
  assert.equal(checkCheckPrecondition({ tag: "input", type: "checkbox" }), undefined);
  assert.equal(checkCheckPrecondition({ tag: "input", type: "radio" }), undefined);
  assert.equal(checkCheckPrecondition({ role: "switch" }), undefined);
  assert.equal(checkCheckPrecondition({ tag: "input", type: "text" }), "not_checkable");
  assert.equal(checkCheckPrecondition({ tag: "button", role: "button" }), "not_checkable");
});

test("checkSelectPrecondition classifies not_multiple and option_not_found with candidates", () => {
  const opts = [
    { value: "in", label: "India" },
    { value: "us", label: "United States" },
  ];
  assert.deepEqual(
    checkSelectPrecondition({ tag: "select", multiple: false, options: opts }, ["in", "us"]),
    {
      code: "not_multiple",
    },
  );
  assert.equal(
    checkSelectPrecondition({ tag: "select", multiple: true, options: opts }, ["in", "us"]),
    undefined,
  );
  assert.equal(checkSelectPrecondition({ tag: "select", options: opts }, ["India"]), undefined);
  assert.deepEqual(checkSelectPrecondition({ tag: "select", options: opts }, ["Mars"]), {
    code: "option_not_found",
    candidates: opts,
  });
});

test("createFormPreconditionError wraps option_not_found candidates inside content boundaries", () => {
  const err = createFormPreconditionError("option_not_found", "no matching option", {
    candidates: [
      { value: "in", label: "India" },
      { value: "us", label: "United States" },
    ],
    origin: "https://example.test/form",
  });
  assert.equal(err.code, "option_not_found");
  assert.ok(err.data?.options);
  assert.equal(err.data.options.length, 2);
  assert.ok(err.data?._boundary?.nonce);
  assert.equal(err.data._boundary.origin, "https://example.test");

  const boundaryPart = err.message.slice(err.message.indexOf("--- begin "));
  const unwrapped = unwrapContentBoundary(boundaryPart);
  assert.ok(unwrapped);
  assert.equal(unwrapped.label, "untrusted-option-candidates");
  assert.deepEqual(JSON.parse(unwrapped.text), [
    { value: "in", label: "India" },
    { value: "us", label: "United States" },
  ]);
});
