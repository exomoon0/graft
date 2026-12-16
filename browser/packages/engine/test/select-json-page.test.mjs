import assert from "node:assert/strict";
import test from "node:test";
import { selectJsonSource } from "../dist/select-json.js";
import { browserDataApi } from "../dist/code-api-data.js";

// The page code is composed from real function sources, so this test runs the exact string a tab
// evaluates: the slicer plus __pageSliceBody, with a stand-in document and window.

function pageSlice() {
  const body = browserDataApi.match(/function __pageSliceBody\(arg\) \{[\s\S]*?\n\}/);
  assert.ok(body, "the page slice body is in browserDataApi");
  const factory = new Function(
    "window",
    "document",
    "arg",
    `${selectJsonSource()}\n${body[0]}\nreturn __pageSliceBody(arg);`,
  );
  return factory;
}

function fakeDocument(text, matches = 1) {
  return {
    querySelectorAll: () => Array.from({ length: matches }, () => ({ textContent: text })),
  };
}

const nextData = JSON.stringify({
  props: {
    pageProps: {
      product: { id: "p1", name: "Kettle", price: 45 },
      items: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, title: `Item ${i + 1}` })),
    },
  },
});

test("the embedded slicer reads an element and returns only the selected values", () => {
  const run = pageSlice();
  const answer = run({}, fakeDocument(nextData), {
    source: "script#__NEXT_DATA__",
    select: {
      name: "props.pageProps.product.name",
      rows: {
        path: "props.pageProps.items.*",
        limit: 2,
        fields: { id: "id", title: "title" },
      },
    },
    maxBytes: 2000,
  });
  assert.deepEqual(answer.values.name, ["Kettle"]);
  assert.deepEqual(answer.values.rows, [
    { id: 1, title: "Item 1" },
    { id: 2, title: "Item 2" },
  ]);
  assert.equal(answer.truncated, true);
  assert.ok(answer.bytes <= 2000);
});

test("a global is read from window, with dots for a path into it", () => {
  const run = pageSlice();
  const answer = run(
    {
      __INITIAL_STATE__: {
        cart: {
          items: [
            { sku: "a", qty: 2 },
            { sku: "b", qty: 1 },
          ],
        },
      },
    },
    fakeDocument(""),
    {
      source: { global: "__INITIAL_STATE__" },
      select: { rows: { path: "cart.items.*", fields: { sku: "sku", qty: "qty" } } },
    },
  );
  assert.deepEqual(answer.values.rows, [
    { sku: "a", qty: 2 },
    { sku: "b", qty: 1 },
  ]);
  assert.deepEqual(answer.missing, []);
});

test("a missing element, an ambiguous one and a missing global are named errors", () => {
  const run = pageSlice();
  const missing = run({}, fakeDocument("", 0), { source: "script#__NEXT_DATA__", select: {} });
  assert.match(missing.error, /NOT_FOUND: 0 elements/);
  const ambiguous = run({}, fakeDocument(nextData, 2), {
    source: "script#__NEXT_DATA__",
    select: {},
  });
  assert.match(ambiguous.error, /AMBIGUOUS: 2 elements/);
  const global = run({}, fakeDocument(""), { source: { global: "__MISSING__" }, select: {} });
  assert.match(global.error, /NOT_FOUND: the page has no global/);
});

test("bad JSON comes back as a named error, never a throw", () => {
  const run = pageSlice();
  const answer = run({}, fakeDocument("{not json"), { source: "script#__NEXT_DATA__", select: {} });
  assert.match(answer.error, /PAGE_DATA:/);
});

test("a list of paths works inside the page too", () => {
  const run = pageSlice();
  const answer = run({}, fakeDocument(nextData), {
    source: "script#__NEXT_DATA__",
    select: ["props.pageProps.product.name", "props.pageProps.product.price"],
  });
  assert.deepEqual(answer.values["props.pageProps.product.name"], ["Kettle"]);
  assert.deepEqual(answer.values["props.pageProps.product.price"], [45]);
});

test("auto source slices every embedded JSON script, skipping ones that are not JSON", () => {
  const docs = {
    querySelectorAll: (selector) =>
      selector.includes("__NEXT_DATA__")
        ? [
            { textContent: JSON.stringify({ a: { id: 1 } }) },
            { textContent: "{bad json" },
            { textContent: JSON.stringify({ a: { id: 2 } }) },
          ]
        : [],
  };
  const run = pageSlice();
  const answer = run({}, docs, { source: "auto", select: { ids: "a.id" } });
  assert.deepEqual(answer.values.ids, [1, 2]);
});

test("auto source falls back to known window state in the page world", () => {
  const run = pageSlice();
  const answer = run(
    { __INITIAL_STATE__: { cart: { items: [{ sku: "a" }, { sku: "b" }] } } },
    { querySelectorAll: () => [] },
    { source: "auto", select: { rows: { path: "cart.items.*", fields: { sku: "sku" } } } },
  );
  assert.deepEqual(answer.values.rows, [{ sku: "a" }, { sku: "b" }]);
});

test("a window source alias and indexed script selection read only what was asked", () => {
  const run = pageSlice();
  const fromWindow = run(
    { __STATE__: { huge: "x".repeat(10000), keep: 7 } },
    { querySelectorAll: () => [] },
    { source: { window: "__STATE__" }, select: { keep: "keep" }, maxBytes: 200 },
  );
  assert.deepEqual(fromWindow.values.keep, [7]);
  assert.ok(fromWindow.bytes < 100, `only the selected value crossed (${fromWindow.bytes} bytes)`);
  const docs = {
    querySelectorAll: () => [
      { textContent: '{"name":"first"}' },
      { textContent: '{"name":"second"}' },
    ],
  };
  const indexed = run({}, docs, {
    source: { selector: 'script[type="application/ld+json"]', index: 1 },
    select: { name: "name" },
  });
  assert.deepEqual(indexed.values.name, ["second"]);
  const all = run({}, docs, {
    source: { selector: 'script[type="application/ld+json"]', all: true },
    select: { name: "name" },
  });
  assert.deepEqual(all.values.name, ["first", "second"]);
});
