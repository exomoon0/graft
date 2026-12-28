import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  newBoundaryNonce,
  parseMaxOutput,
  processBoundaryNonce,
  truncateOutput,
  unwrapContentBoundary,
  withBoundaryJson,
  wrapContentBoundary,
  wrapDialogBoundary,
  wrapErrorBoundary,
} from "@graft/protocol";
import { formatJsonWithCap } from "browserkit/dist/output.js";
import { formatResult } from "browserkit/dist/format.js";
import { runToolSafely, text as mcpText } from "../dist/mcp-reply.js";
import { errorResult } from "../dist/mcp-code-mode.js";

test("CSPRNG boundary nonces are 128-bit hex, unique per call, and stable per process", () => {
  const a = newBoundaryNonce();
  const b = newBoundaryNonce();
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.match(b, /^[a-f0-9]{32}$/);
  assert.notEqual(a, b);
  assert.equal(processBoundaryNonce(), processBoundaryNonce());
  assert.match(processBoundaryNonce(), /^[a-f0-9]{32}$/);
});

test("content, error, and dialog wrappers emit matching nonce markers and sanitize origin", () => {
  const wrapped = wrapContentBoundary("hello page", { origin: "https://example.com/path?q=1" });
  const parsed = unwrapContentBoundary(wrapped);
  assert.ok(parsed);
  assert.equal(parsed.label, "untrusted-page-content");
  assert.equal(parsed.origin, "https://example.com");
  assert.equal(parsed.text, "hello page");

  const injected = wrapContentBoundary("payload", { origin: "https://bad.test\r\n-- fake" });
  const injectedParsed = unwrapContentBoundary(injected);
  assert.ok(injectedParsed);
  assert.ok(!injectedParsed.origin?.includes("\n"));
  assert.ok(!injectedParsed.origin?.includes("--"));

  const errWrapped = wrapErrorBoundary("button blocked by modal", { origin: "https://a.test" });
  const errParsed = unwrapContentBoundary(errWrapped);
  assert.ok(errParsed);
  assert.equal(errParsed.label, "untrusted-page-error");
  assert.equal(errParsed.text, "button blocked by modal");

  const dlgWrapped = wrapDialogBoundary("Leave site?", { origin: "https://a.test" });
  const dlgParsed = unwrapContentBoundary(dlgWrapped);
  assert.ok(dlgParsed);
  assert.equal(dlgParsed.label, "untrusted-page-dialog");
  assert.equal(dlgParsed.text, "Leave site?");
});

test("withBoundaryJson attaches _boundary metadata for objects and wraps primitives", () => {
  const obj = withBoundaryJson({ ok: true, count: 2 }, { origin: "https://example.com/x" });
  assert.equal(obj.ok, true);
  assert.equal(obj.count, 2);
  assert.equal(obj._boundary.nonce, processBoundaryNonce());
  assert.equal(obj._boundary.origin, "https://example.com");

  const arr = withBoundaryJson([1, 2, 3]);
  assert.deepEqual(arr.value, [1, 2, 3]);
  assert.equal(arr._boundary.nonce, processBoundaryNonce());
});

test("parseMaxOutput and truncateOutput enforce honest truncation", () => {
  assert.equal(DEFAULT_MAX_OUTPUT_CHARS, 60_000);
  assert.equal(parseMaxOutput(undefined), undefined);
  assert.equal(parseMaxOutput("500"), 500);
  assert.throws(() => parseMaxOutput("0"));
  assert.throws(() => parseMaxOutput("-10"));
  assert.throws(() => parseMaxOutput("12.5"));
  assert.throws(() => parseMaxOutput("abc"));
  assert.throws(() => parseMaxOutput(""));

  const intact = truncateOutput("short", 10);
  assert.equal(intact.truncated, false);
  assert.equal(intact.text, "short");

  const clipped = truncateOutput("abcdefghij", 4);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.originalLength, 10);
  assert.equal(clipped.maxChars, 4);
  assert.match(
    clipped.text,
    /^abcd\n\[\.\.\. truncated: 6 of 10 characters omitted \(max-output=4\)\]$/,
  );
});

test("formatJsonWithCap returns valid JSON truncation metadata when over cap", () => {
  const small = formatJsonWithCap({ ok: true }, 100);
  assert.deepEqual(JSON.parse(small), { ok: true });

  const large = formatJsonWithCap({ data: "x".repeat(200) }, 25);
  const parsed = JSON.parse(large);
  assert.equal(parsed._truncated, true);
  assert.equal(parsed._maxOutput, 25);
  assert.ok(parsed._originalLength > 200);
  assert.equal(parsed.preview.length, 25);
});

test("formatResult wraps untrusted output, value, dialogs, and errors when boundary enabled", () => {
  const formatted = formatResult(
    {
      output: "printed line",
      value: { title: "Hi" },
      dialogs: ["Confirm action?"],
      error: "boom",
    },
    { boundary: true, origin: "https://shop.test/cart" },
  );
  const nonce = processBoundaryNonce();
  assert.ok(
    formatted.text.includes(
      `--- begin untrusted-page-content nonce=${nonce} origin=https://shop.test ---`,
    ),
  );
  assert.ok(
    formatted.text.includes(
      `--- begin untrusted-page-dialog nonce=${nonce} origin=https://shop.test ---`,
    ),
  );
  assert.ok(
    formatted.text.includes(
      `--- begin untrusted-page-error nonce=${nonce} origin=https://shop.test ---`,
    ),
  );
});

test("MCP text, runToolSafely, and errorResult apply boundary markers and maxOutput", async () => {
  const strReply = mcpText("0123456789", {
    boundary: true,
    origin: "https://example.test",
    maxOutput: 5,
  });
  const parsedStr = unwrapContentBoundary(strReply.content[0].text);
  assert.ok(parsedStr);
  assert.equal(parsedStr.origin, "https://example.test");
  assert.match(parsedStr.text, /^01234\n\[\.\.\. truncated: 5 of 10/);

  const jsonReply = mcpText({ items: ["a"] }, { boundary: true, origin: "https://example.test" });
  const parsedJson = JSON.parse(jsonReply.content[0].text);
  assert.deepEqual(parsedJson.items, ["a"]);
  assert.equal(parsedJson._boundary.nonce, processBoundaryNonce());
  assert.equal(parsedJson._boundary.origin, "https://example.test");

  const safeErr = await runToolSafely(
    async () => {
      throw new Error("dialog text");
    },
    (message) => ({ content: [{ type: "text", text: message }] }),
    { boundary: true, origin: "https://example.test" },
  );
  assert.equal(safeErr.isError, true);
  assert.equal(unwrapContentBoundary(safeErr.content[0].text)?.label, "untrusted-page-error");

  const codeErr = errorResult(new Error("page crashed"), { origin: "https://example.test" });
  assert.equal(codeErr.isError, true);
  const codeErrParsed = unwrapContentBoundary(codeErr.content[0].text);
  assert.equal(codeErrParsed?.label, "untrusted-page-error");
  assert.equal(codeErrParsed?.text, "page crashed");
});
