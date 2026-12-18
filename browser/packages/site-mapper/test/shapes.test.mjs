import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyNamedShape,
  deleteShape,
  getShape,
  listShapes,
  parseShapePath,
  prepareShape,
  projectShape,
  readSiteShapes,
  saveShape,
  siteDir,
  siteMapper,
  validateShapeFields,
} from "../dist/index.js";

const SITE = "shop.example";

async function home(t, site = SITE) {
  const dir = await mkdtemp(join(tmpdir(), "site-shapes-"));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, "sites", site), { recursive: true });
  await writeFile(
    join(dir, "sites", site, "model.json"),
    JSON.stringify({
      version: 1,
      site,
      title: site,
      generatedAt: "2026-01-01T00:00:00.000Z",
      origins: [`https://${site}`],
      security: [],
      operations: [
        {
          id: "listItems",
          summary: "List items",
          method: "GET",
          origin: `https://${site}`,
          path: "/api/items",
          kind: "rest",
          params: [],
          responses: {
            200: {
              mime: "application/json",
              schema: { type: "object", properties: { items: { type: "array" } } },
            },
          },
          role: "read",
          security: [],
          dependencies: [],
          confidence: 1,
          bucket: "high",
          flags: [],
          sampleCount: 1,
          sources: [],
          pageUrls: [],
          samples: [],
        },
      ],
      pages: [],
      channels: [],
      components: {},
      noise: [],
      stats: { exchanges: 0, kept: 0, captures: [] },
    }),
  );
  return dir;
}

async function shapeClient(site, payload, counter) {
  return siteMapper(site, {
    model: await JSON.parse(await readFile(join(siteDir(site), "model.json"), "utf8")),
    transport: "direct",
    session: false,
    transports: {
      direct: {
        name: "direct",
        send: async () => {
          counter.calls += 1;
          return { status: 200, headers: {}, json: payload };
        },
      },
      page: {
        name: "page",
        send: async () => {
          counter.calls += 1;
          return { status: 200, headers: {}, json: payload };
        },
      },
    },
  });
}

test("shape set/get/list/delete persist atomically in the site folder and survive reload", async (t) => {
  await home(t);
  const saved = await saveShape(SITE, "listItems", "compact", {
    id: "id",
    title: "name",
    items: { ids: "items.*.id", names: "items.*.name" },
  });
  assert.deepEqual(saved, {
    site: SITE,
    operation: "listItems",
    name: "compact",
    version: 1,
    fields: {
      id: "id",
      title: "name",
      items: { ids: "items.*.id", names: "items.*.name" },
    },
  });
  const file = join(siteDir(SITE), "shapes.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  assert.equal(raw.version, 1);
  assert.deepEqual(raw.shapes.listItems.compact, {
    version: 1,
    fields: { id: "id", title: "name", items: { ids: "items.*.id", names: "items.*.name" } },
  });
  assert.equal(JSON.stringify(raw).includes("credential"), false);
  const reloaded = await readSiteShapes(SITE);
  assert.equal(reloaded.version, 1);
  assert.deepEqual((await getShape(SITE, "listItems", "compact")).fields, saved.fields);
  assert.deepEqual(
    (await listShapes(SITE, "listItems")).map((entry) => entry.name),
    ["compact"],
  );
  assert.deepEqual((await prepareShape(SITE, "listItems", "compact")).fields, saved.fields);
  await saveShape(SITE, "listItems", "alpha", { id: "id" });
  assert.deepEqual(
    (await listShapes(SITE, "listItems")).map((entry) => entry.name),
    ["alpha", "compact"],
  );
  assert.deepEqual(await deleteShape(SITE, "listItems", "compact"), {
    site: SITE,
    operation: "listItems",
    name: "compact",
    deleted: true,
  });
  await assert.rejects(() => getShape(SITE, "listItems", "compact"), /Available shapes: alpha/);
  await assert.rejects(() => deleteShape(SITE, "listItems", "missing"), /Available shapes/);
  await saveShape(SITE, "listItems", "only", { id: "id" });
  await deleteShape(SITE, "listItems", "only");
  await deleteShape(SITE, "listItems", "alpha");
  assert.equal((await readSiteShapes(SITE)).shapes.listItems, undefined);
  assert.equal((await listShapes(SITE, "listItems")).length, 0);
});

test("shape management errors clearly for missing site/operation/name and bad input", async (t) => {
  await home(t);
  await assert.rejects(
    () => saveShape("unmapped.example", "listItems", "x", { id: "id" }),
    /not mapped yet/,
  );
  await assert.rejects(
    () => saveShape(SITE, "missingOp", "x", { id: "id" }),
    /has no operation missingOp/,
  );
  await assert.rejects(() => getShape(SITE, "missingOp", "x"), /has no operation missingOp/);
  await assert.rejects(() => listShapes(SITE, "missingOp"), /has no operation missingOp/);
  await assert.rejects(() => deleteShape(SITE, "missingOp", "x"), /has no operation missingOp/);
  await assert.rejects(
    () => saveShape(SITE, "listItems", "bad name!", { id: "id" }),
    /Shape name must be/,
  );
  await assert.rejects(() => getShape(SITE, "listItems", "nope"), /No shapes saved/);
  await assert.rejects(() => saveShape(SITE, "listItems", "x", {}), /at least one field/);
  await assert.rejects(() => saveShape(SITE, "listItems", "x", { id: 4 }), /dot path string/);
  await saveShape(SITE, "listItems", "compact", { id: "id" });
  await assert.rejects(() => getShape(SITE, "listItems", "nope"), /Available shapes: compact/);
  await assert.rejects(() => prepareShape(SITE, "listItems", "nope"), /Available shapes: compact/);
});

test("projection is deterministic for nested paths, arrays and missing fields", () => {
  const fields = {
    id: "id",
    title: "info.title",
    author: { name: "user.name", id: "user.id" },
    prices: "items.*.price",
    first: "items[0].name",
    tags: "tags.*",
    labels: "byKey.*.label",
    missing: "nope.deep",
    missingNested: { x: "no.x" },
  };
  const value = {
    id: 7,
    info: { title: "Lamp" },
    user: { name: "Ana" },
    items: [{ price: 10, name: "first" }, { price: 20 }],
    tags: ["a", "b"],
    byKey: { z: { label: "Z" }, a: { label: "A" } },
    extra: "ignored",
  };
  const expected = {
    id: 7,
    title: "Lamp",
    author: { name: "Ana", id: null },
    prices: [10, 20],
    first: "first",
    tags: ["a", "b"],
    labels: ["Z", "A"],
    missing: null,
    missingNested: { x: null },
  };
  assert.deepEqual(projectShape(value, fields), expected);
  assert.deepEqual(projectShape(value, fields), expected);
  assert.deepEqual(
    projectShape([value, { id: 8, info: { title: "Shade" } }], {
      id: "id",
      title: "info.title",
      prices: "items.*.price",
    }),
    [
      { id: 7, title: "Lamp", prices: [10, 20] },
      { id: 8, title: "Shade", prices: null },
    ],
  );
  assert.deepEqual(projectShape({ items: [] }, { ids: "items.*.id" }), { ids: [] });
  assert.deepEqual(projectShape({ items: [{ a: 1 }, { b: 2 }] }, { ids: "items.*.id" }), {
    ids: [null, null],
  });
  const cycle = { name: "n" };
  cycle.self = cycle;
  assert.deepEqual(projectShape(cycle, { name: "name", self: "self" }), {
    name: "n",
    self: { name: "n", self: null },
  });
  assert.deepEqual(
    projectShape({ big: 10n, nan: Number.NaN, fn: () => 1 }, { big: "big", nan: "nan", fn: "fn" }),
    {
      big: "10",
      nan: null,
      fn: null,
    },
  );
});

test("invalid and prototype-polluting paths and fields are rejected", async (t) => {
  await home(t);
  for (const path of [
    "",
    "a..b",
    ".a",
    "a.",
    "a[0",
    "a[]",
    "a]b",
    "__proto__.x",
    "a.constructor.b",
    "a.prototype",
    "a[__proto__]",
  ]) {
    assert.throws(
      () => parseShapePath(path),
      /Shape path|Invalid shape path|empty|unsafe|unclosed|unexpected/,
      path,
    );
  }
  assert.deepEqual(parseShapePath("items[0].user['name']"), ["items", "0", "user", "name"]);
  assert.deepEqual(parseShapePath("items.*.id"), ["items", "*", "id"]);
  assert.throws(() => validateShapeFields(JSON.parse('{"__proto__":"id"}')), /unsafe key/);
  assert.throws(() => validateShapeFields({ constructor: "id" }), /unsafe key/);
  let deep = { leaf: "id" };
  for (let i = 0; i < 6; i += 1) deep = { nested: deep };
  assert.throws(() => validateShapeFields(deep), /nested too deeply/);
  const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, "id"]));
  assert.throws(() => validateShapeFields(many), /too many fields/);
  assert.throws(() => validateShapeFields({ "bad\u0000key": "id" }), /control characters/);

  await writeFile(join(siteDir(SITE), "shapes.json"), "{not json");
  await assert.rejects(() => readSiteShapes(SITE), /not valid JSON/);
  await writeFile(join(siteDir(SITE), "shapes.json"), JSON.stringify({ version: 2, shapes: {} }));
  await assert.rejects(() => readSiteShapes(SITE), /unsupported version/);
  await writeFile(
    join(siteDir(SITE), "shapes.json"),
    JSON.stringify({
      version: 1,
      shapes: { listItems: { compact: { version: 1, fields: { id: "__proto__.id" } } } },
    }),
  );
  await assert.rejects(() => readSiteShapes(SITE), /unsafe key/);
  await assert.rejects(
    () => applyNamedShape(SITE, "listItems", "compact", { id: 1 }),
    /are invalid/,
  );
});

test("siteMapper.call applies a saved shape, stays backward compatible without one, and fails closed on unknown names", async (t) => {
  await home(t);
  const payload = {
    items: [
      { id: 1, name: "lamp", price: 40 },
      { id: 2, name: "shade", price: 20 },
    ],
    total: 2,
    debug: { secret: "not for the caller" },
  };
  await saveShape(SITE, "listItems", "compact", {
    ids: "items.*.id",
    names: "items.*.name",
    total: "total",
    absent: "missing.path",
  });
  const api = await shapeClient(SITE, payload, { calls: 0 });
  const raw = await api.call("listItems");
  assert.deepEqual(raw, payload);
  const shaped = await api.call("listItems", {}, { shape: "compact" });
  assert.deepEqual(shaped, { ids: [1, 2], names: ["lamp", "shade"], total: 2, absent: null });
  assert.equal("debug" in shaped, false);
  const before = await applyNamedShape(SITE, "listItems", "compact", payload);
  assert.deepEqual(before, shaped);

  const counter = { calls: 0 };
  const guarded = await shapeClient(SITE, payload, counter);
  await assert.rejects(
    () => guarded.call("listItems", {}, { shape: "nope" }),
    /Unknown shape "nope" for shop\.example listItems\. Available shapes: compact/,
  );
  assert.equal(counter.calls, 0, "unknown shape failed before any request was sent");
});
