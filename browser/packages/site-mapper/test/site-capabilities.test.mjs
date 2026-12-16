import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WEBMCP_PRECEDENCE, siteCapabilities, withWebMcp } from "../dist/site-capabilities.js";
import {
  builtinAbilities,
  handleSiteMapperRequest,
  listAbilities,
  siteName,
} from "../dist/index.js";

async function writeFixture(root, site) {
  const dir = join(root, "sites", site);
  await mkdir(join(dir, "abilities"), { recursive: true });
  await writeFile(
    join(dir, "model.json"),
    JSON.stringify({
      site,
      generatedAt: new Date().toISOString(),
      operations: [
        {
          id: "searchProducts",
          summary: "Search products",
          path: "/search",
          method: "GET",
          role: "read",
          capabilities: ["search"],
          params: [{ name: "q", in: "query" }],
          responses: { 200: { mime: "application/json", schema: { type: "object" } } },
        },
        {
          id: "createOrder",
          summary: "Create order",
          path: "/orders",
          method: "POST",
          role: "action",
          params: [{ name: "item", in: "body" }],
          responses: { 201: { mime: "application/json", schema: { type: "object" } } },
        },
      ],
    }),
  );
  await writeFile(
    join(dir, "abilities", "products.json"),
    JSON.stringify({
      name: "products",
      site,
      description: "List products",
      kind: "read",
      inputs: { type: "object", properties: { page: { type: "number" } } },
      ways: [{ kind: "api", operation: "searchProducts" }],
      options: {},
      stats: { runs: 3, failures: 0, lastOkAt: new Date().toISOString() },
      createdBy: "user",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  await writeFile(join(dir, "notes.md"), "# Site\n\ngate needs Accept\n");
}

test("capabilities merge abilities, operations and notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "bue-caps-"));
  const old = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  const site = "shop.example";
  await writeFixture(root, site);
  try {
    const answer = await siteCapabilities(site);
    assert.equal(answer.site, site);
    assert.deepEqual(
      answer.abilities.map((ability) => ability.name),
      ["products"],
    );
    assert.deepEqual(answer.abilities[0].ways, ["api"]);
    assert.equal(answer.abilities[0].stats.runs, 3);
    assert.deepEqual(
      answer.operations.map((operation) => operation.name),
      ["searchProducts", "createOrder"],
    );
    assert.deepEqual(answer.operations[0].capabilities, ["search"]);
    assert.equal(answer.operations[0].effect, "read");
    assert.equal(answer.operations[1].effect, "write");
    assert.equal(answer.abilities[0].effect, "read");
    assert.match(answer.notes, /gate needs Accept/);
  } finally {
    if (old === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = old;
    await rm(root, { recursive: true, force: true });
  }
});

test("withWebMcp merges native tools as source webmcp, wins name collisions, and honors write hints", () => {
  const base = {
    site: "shop.example",
    abilities: [
      {
        name: "search",
        title: "Compiled search",
        does: "read",
        effect: "read",
        group: "lookup",
        inputs: ["q"],
        ways: ["api"],
      },
      {
        name: "orders",
        title: "Orders",
        does: "read",
        effect: "read",
        group: "lookup",
        inputs: [],
        ways: ["api"],
      },
    ],
    lookups: [],
    changes: [],
    operations: [],
    notes: "",
  };
  const merged = withWebMcp(base, [
    {
      name: "search",
      title: "Search products",
      description: "Native search",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      annotations: { readOnlyHint: true },
    },
    { name: "checkout", description: "Pay now", annotations: { destructiveHint: true } },
    { name: "", description: "nameless tools are dropped" },
  ]);
  const byName = Object.fromEntries(merged.abilities.map((ability) => [ability.name, ability]));
  assert.equal(byName.search.source, "webmcp");
  assert.equal(byName.search.title, "Search products");
  assert.deepEqual(byName.search.inputs, ["query"]);
  assert.deepEqual(byName.search.ways, ["webmcp"]);
  assert.equal(byName.search.does, "read");
  assert.equal(byName.orders.source, undefined);
  assert.equal(byName.checkout.does, "write");
  assert.deepEqual(
    merged.changes.map((ability) => ability.name),
    ["checkout"],
  );
  assert.match(WEBMCP_PRECEDENCE, /native page WebMCP tool > compiled/);
  assert.equal(withWebMcp(base, []), base);
});

test("short site keys resolve to the same canonical site across registry, abilities and capabilities", async () => {
  const root = await mkdtemp(join(tmpdir(), "bue-alias-"));
  const old = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  await writeFixture(root, "x.com");
  try {
    assert.equal(siteName("x"), "x.com");
    assert.equal(siteName("x.com"), "x.com");
    assert.equal(siteName("twitter.com"), "x.com");
    assert.equal(siteName("https://www.twitter.com/user/status/1"), "x.com");
    assert.equal(siteName("shop.example"), "shop.example");
    const caps = await siteCapabilities("x");
    assert.equal(caps.site, "x.com");
    assert.deepEqual(caps.abilities.map((ability) => ability.name).sort(), [
      "products",
      "research",
      "thread",
    ]);
    assert.deepEqual(
      caps.operations.map((operation) => operation.name),
      ["searchProducts", "createOrder"],
    );
    for (const key of ["x", "x.com", "twitter", "twitter.com"]) {
      assert.deepEqual(
        (await listAbilities(key)).map((ability) => ability.name).sort(),
        ["products", "research", "thread"],
        key,
      );
      assert.deepEqual(
        builtinAbilities(key)
          .map((ability) => ability.name)
          .sort(),
        ["research", "thread"],
        key,
      );
      assert.equal((await siteCapabilities(key)).site, "x.com", key);
    }
    const ops = await handleSiteMapperRequest({ siteMapper: "operations", site: "x" });
    assert.ok(Array.isArray(ops));
    assert.deepEqual(ops.map((operation) => operation.id).sort(), [
      "createOrder",
      "searchProducts",
    ]);
  } finally {
    if (old === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = old;
    await rm(root, { recursive: true, force: true });
  }
});

test("an ability file with no options or inputs still lists", async () => {
  const root = await mkdtemp(join(tmpdir(), "s2a-bare-"));
  const old = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  try {
    const dir = join(root, "sites", "bare.test", "abilities");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "find_lamp.json"),
      JSON.stringify({ name: "find_lamp", kind: "read", ways: [{ kind: "page", collect: {} }] }),
    );
    const caps = await siteCapabilities("bare.test");
    assert.deepEqual(
      caps.abilities.map((item) => item.name),
      ["find_lamp"],
    );
    assert.deepEqual(caps.abilities[0].inputs, []);
  } finally {
    if (old === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = old;
    await rm(root, { recursive: true, force: true });
  }
});
