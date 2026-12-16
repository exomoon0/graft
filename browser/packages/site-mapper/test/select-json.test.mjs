import test from "node:test";
import assert from "node:assert/strict";
import { selectJson, selectJsonAll, DEFAULT_MAX_BYTES } from "../dist/select-json.js";
import { pageDataExpression, sliceEmbedded } from "../dist/page-data.js";

const nextData = {
  props: {
    pageProps: {
      store: {
        name: "Pomerado",
        items: Array.from({ length: 40 }, (_, i) => ({
          id: i + 1,
          title: `Item ${i + 1}`,
          price: { amount: i + 10, currency: "INR" },
        })),
      },
      flags: { beta: true },
    },
  },
};

test("nested dot paths and bracket indices select the same value", () => {
  const plain = selectJson(nextData, { name: "props.pageProps.store.name" });
  const bracket = selectJson(nextData, { name: "props['pageProps'].store['name']" });
  assert.deepEqual(plain.values.name, ["Pomerado"]);
  assert.deepEqual(bracket.values.name, ["Pomerado"]);
});

test("a wildcard and a limit slice an array of records", () => {
  const result = selectJson(nextData, {
    items: {
      path: "props.pageProps.store.items.*",
      limit: 3,
      fields: { id: "id", title: "title", price: "price.amount" },
    },
  });
  assert.deepEqual(result.values.items, [
    { id: 1, title: "Item 1", price: 10 },
    { id: 2, title: "Item 2", price: 11 },
    { id: 3, title: "Item 3", price: 12 },
  ]);
  assert.equal(result.truncated, true, "the limit cut the rest");
});

test("a missing key is listed and its value is an empty array", () => {
  const result = selectJson(nextData, { nothing: "props.pageProps.store.missing.value" });
  assert.deepEqual(result.values.nothing, []);
  assert.deepEqual(result.missing, ["nothing"]);
});

test("missing fields inside a match are null, not dropped", () => {
  const result = selectJson(
    { rows: [{ id: 1 }, { id: 2, title: "Two" }] },
    { rows: { path: "rows.*", fields: { id: "id", title: "title" } } },
  );
  assert.deepEqual(result.values.rows, [
    { id: 1, title: null },
    { id: 2, title: "Two" },
  ]);
});

test("JSON text is parsed; percent-encoded text decodes first", () => {
  const text = JSON.stringify({ a: { b: 7 } });
  assert.deepEqual(selectJson(text, { b: "a.b" }).values.b, [7]);
  assert.deepEqual(
    selectJson(encodeURIComponent(text), { b: "a.b" }, { decode: "uri" }).values.b,
    [7],
  );
  assert.throws(() => selectJson("{not json", { a: "a" }), /JSON/);
});

test("a cycle becomes a marker instead of hanging or throwing", () => {
  const node = { name: "root", child: {} };
  node.child = { parent: node, name: "child" };
  const result = selectJson(node, { tree: "" });
  assert.deepEqual(result.values.tree, [
    { name: "root", child: { parent: "[Circular]", name: "child" } },
  ]);
});

test("values JSON cannot hold never throw", () => {
  const input = {
    big: 10n,
    fn: () => 1,
    symbol: Symbol("x"),
    nan: Number.NaN,
    missing: undefined,
  };
  const result = selectJson(input, { all: "" });
  assert.deepEqual(result.values.all, [
    {
      big: "10",
      fn: null,
      symbol: null,
      nan: null,
      missing: null,
    },
  ]);
});

test("the byte budget is a strict ceiling and marks the answer truncated", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    title: `Row ${i} ${"x".repeat(40)}`,
  }));
  const result = selectJson({ rows }, { rows: "rows.*" }, { maxBytes: 600 });
  assert.ok(result.bytes <= 600, `${result.bytes} bytes`);
  assert.equal(result.truncated, true);
  assert.ok(result.values.rows.length > 0 && result.values.rows.length < 200);
  assert.ok(Buffer.byteLength(JSON.stringify(result.values)) <= 600);
});

test("the default budget is 200,000 bytes", () => {
  const big = selectJson({ blob: "y".repeat(300_000) }, { blob: "blob" });
  assert.equal(big.bytes <= DEFAULT_MAX_BYTES, true);
  assert.equal(big.truncated, true);
});

test("sliceEmbedded runs the same selection over data already read", () => {
  const result = sliceEmbedded(
    { next: nextData },
    { select: { name: "next.props.pageProps.store.name" } },
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.values.name, ["Pomerado"]);
});

test("pageDataExpression carries the selector, selection and budget into the page", () => {
  const expression = pageDataExpression("https://example.test/list", {
    selector: "script#__NEXT_DATA__",
    select: { name: { path: "props.name", limit: 1 } },
    maxBytes: 4096,
  });
  assert.match(expression, /script#__NEXT_DATA__/);
  assert.match(expression, /props\.name/);
  assert.match(expression, /4096/);
  assert.match(expression, /function selectJson/);
});

test("a list of paths returns one array per path, keyed by the path text", () => {
  const result = selectJson(nextData, [
    "props.pageProps.store.name",
    "props.pageProps.store.items.*.title",
  ]);
  assert.deepEqual(result.values["props.pageProps.store.name"], ["Pomerado"]);
  assert.deepEqual(result.values["props.pageProps.store.items.*.title"].slice(0, 2), [
    "Item 1",
    "Item 2",
  ]);
});

test("a named selection in a path list uses its name as the output key", () => {
  const result = selectJson(nextData, [
    { name: "top", path: "props.pageProps.store.items.*", limit: 1, fields: { id: "id" } },
  ]);
  assert.deepEqual(result.values.top, [{ id: 1 }]);
});

test("selectJsonAll merges matches across sources and skips non-JSON with skipInvalid", () => {
  const jsonLd = [
    '{"@type":"Product","name":"Kettle"}',
    "{not json",
    '{"@type":"Product","name":"Teapot"}',
  ];
  const result = selectJsonAll(jsonLd, { names: "name" }, { skipInvalid: true });
  assert.deepEqual(result.values.names, ["Kettle", "Teapot"]);
  assert.deepEqual(result.missing, []);
  const strict = selectJsonAll(['{"name":"one"}', '{"name":"two"}'], {
    names: "name",
  });
  assert.deepEqual(strict.values.names, ["one", "two"]);
});
