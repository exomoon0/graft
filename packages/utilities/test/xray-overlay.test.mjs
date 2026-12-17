import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  XrayConfigError,
  XrayInspector,
  XraySelectorError,
  buildOverlayModel,
  buildOverlayScript,
  extractXrayRecords,
  exportXrayRecords,
  loadXrayConfig,
  loadXrayConfigEnrichment,
  loadXrayEnrichment,
  matchUrlPattern,
  normaliseEnrichment,
  parseXrayConfig,
  readPath,
} from "../dist/index.js";
function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
function closeServer(server) {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}
class FakeCdp {
  handlers = /* @__PURE__ */ new Map();
  sources = /* @__PURE__ */ new Map();
  fetched = [];
  enabled = [];
  bodyFor(requestId, url) {
    this.sources.set(requestId, url);
  }
  async send(method, params) {
    if (method === "Network.enable") {
      this.enabled.push(method);
      return {};
    }
    if (method === "Network.getResponseBody") {
      const requestId = String(params?.requestId ?? "");
      const url = this.sources.get(requestId);
      if (!url) throw new Error(`No response body for ${requestId}`);
      this.fetched.push(requestId);
      const response = await fetch(url);
      return { body: await response.text(), base64Encoded: false };
    }
    throw new Error(`Unexpected CDP call ${method}`);
  }
  on(method, handler) {
    const set = this.handlers.get(method) ?? /* @__PURE__ */ new Set();
    set.add(handler);
    this.handlers.set(method, set);
    return () => set.delete(handler);
  }
  emit(method, params) {
    for (const handler of this.handlers.get(method) ?? []) {
      handler({ method, params });
    }
  }
}
const RULES = `
version: 1
rules:
  - id: inventory
    match:
      - "*/api/inventory*"
    rows: items
    entity: id
    fields:
      - stock
      - "pricing.cost"
      - path: internal.score
        label: score
overlay:
  title: X-Ray
  position: top-right
  maxRows: 4
`;
test("URL globs match absolute URLs and reject broad patterns", () => {
  assert.equal(matchUrlPattern("*/api/items*", "https://site.test/api/items?page=2"), true);
  assert.equal(matchUrlPattern("https://site.test/*", "https://site.test/a/b"), true);
  assert.equal(matchUrlPattern("https://site.test/*", "https://other.test/a"), false);
  assert.equal(matchUrlPattern("http://127.0.0.1:3000/api/*", "http://127.0.0.1:3000/api/x"), true);
  assert.throws(() => matchUrlPattern("api/items", "https://site.test/api/items"), XrayConfigError);
  assert.throws(() => matchUrlPattern("", "https://site.test/"), XrayConfigError);
});
test("dot, index, and wildcard selectors read JSON without inventing values", () => {
  const body = { data: { items: [{ score: 4 }, { score: 9 }] }, list: ["a", "b"] };
  assert.deepEqual(readPath(body, "data.items[1].score"), { found: true, value: 9 });
  assert.deepEqual(readPath(body, "$.data.items[*].score"), { found: true, value: [4, 9] });
  assert.deepEqual(readPath(body, "list[2]"), { found: false, value: void 0 });
  assert.deepEqual(readPath(body, "data.missing.score"), { found: false, value: void 0 });
  assert.throws(() => readPath(body, "data.__proto__.score"), XraySelectorError);
  assert.throws(() => readPath(body, "data[not-an-index]"), XraySelectorError);
  assert.throws(() => readPath(body, ""), XraySelectorError);
});
test("x-ray config parses selectors, rows, and overlay defaults", () => {
  const config = parseXrayConfig(RULES);
  assert.equal(config.rules.length, 1);
  const rule = config.rules[0];
  assert.equal(rule?.id, "inventory");
  assert.deepEqual(rule?.match, ["*/api/inventory*"]);
  assert.equal(rule?.rows, "items");
  assert.equal(rule?.entity, "id");
  assert.deepEqual(
    rule?.fields.map((field) => field.label),
    ["stock", "pricing.cost", "score"],
  );
  assert.equal(config.overlay.position, "top-right");
  assert.equal(config.overlay.maxRows, 4);
  assert.equal(config.overlay.enabled, true);
});
test("x-ray config is display-only and rejects rewrite options", () => {
  assert.throws(
    () =>
      parseXrayConfig(`
version: 1
rules:
  - id: inventory
    match: "*/api/*"
    fields: [stock]
    rewrite: true
`),
    /not supported/,
  );
  assert.throws(
    () =>
      parseXrayConfig(`
version: 1
overlay:
  title: X
  removeBlur: true
rules:
  - id: inventory
    match: "*/api/*"
    fields: [stock]
`),
    /not supported/,
  );
  assert.throws(
    () =>
      parseXrayConfig(`
version: 1
rules:
  - id: inventory
    match: "api/items"
    fields: [stock]
`),
    XrayConfigError,
  );
  assert.throws(() => parseXrayConfig("version: 1\nrules: []\n"), /non-empty list/);
});
test("config loading resolves enrichment beside the rules file", () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-xray-"));
  writeFileSync(
    join(dir, "rules.yaml"),
    `
version: 1
enrichment: ./scores.json
rules:
  - id: inventory
    match: "*/api/inventory*"
    fields: [stock]
    enrichment: ./rule.json
`,
  );
  writeFileSync(join(dir, "scores.json"), JSON.stringify({ 7: { tags: ["hot"], score: 9 } }));
  writeFileSync(join(dir, "rule.json"), JSON.stringify({ 7: { tags: ["rule"], score: 1 } }));
  const loaded = loadXrayConfig(join(dir, "rules.yaml"));
  assert.equal(loaded.config.enrichment, resolve(dir, "scores.json"));
  assert.equal(loaded.config.rules[0]?.enrichment, resolve(dir, "rule.json"));
  const enrichment = loadXrayEnrichment(loaded.config.enrichment);
  assert.deepEqual(normaliseEnrichment(enrichment["7"]), {
    tags: ["hot"],
    extras: { score: 9 },
  });
  const source = loadXrayConfigEnrichment(loaded.config);
  assert.equal(typeof source, "function");
  const forRule = source("7", loaded.config.rules[0]);
  assert.deepEqual(normaliseEnrichment(forRule), { tags: ["rule"], extras: { score: 1 } });
  assert.throws(() => loadXrayEnrichment(join(dir, "missing.json")), XrayConfigError);
});
test("enrichment adds tags and extra fields by entity id", () => {
  const rule = parseXrayConfig(RULES).rules[0];
  assert.ok(rule);
  const records = extractXrayRecords(
    {
      body: {
        items: [
          { id: 7, stock: 12, pricing: { cost: 99 }, internal: { score: 4 } },
          { id: 8, stock: 0, pricing: { cost: 5 }, internal: { score: 1 } },
        ],
      },
      url: "http://127.0.0.1/api/inventory",
      requestId: "r1",
      status: 200,
      enrichment: {
        7: { tags: ["hot", "priority"], score: 9 },
      },
    },
    rule,
  );
  assert.equal(records.length, 2);
  assert.equal(records[0]?.entityId, "7");
  assert.deepEqual(records[0]?.fields, { stock: 12, "pricing.cost": 99, score: 4 });
  assert.deepEqual(records[0]?.tags, ["hot", "priority"]);
  assert.deepEqual(records[0]?.enrichment, { score: 9 });
  assert.deepEqual(records[1]?.tags, []);
});
test("row extraction auto-detects envelopes and skips rows without selected fields", () => {
  const rule = parseXrayConfig(`
version: 1
rules:
  - id: search
    match: "*/search*"
    fields: [name]
`).rules[0];
  assert.ok(rule);
  const records = extractXrayRecords(
    {
      body: { results: [{ name: "Alpha" }, { other: 1 }, { name: "Beta" }] },
      url: "http://127.0.0.1/search",
      requestId: "r2",
    },
    rule,
  );
  assert.deepEqual(
    records.map((record) => record.fields.name),
    ["Alpha", "Beta"],
  );
});
test("overlay model caps rows and formats values for display", () => {
  const records = Array.from({ length: 8 }, (_value, index) => ({
    ruleId: "inventory",
    url: "http://127.0.0.1/api/inventory",
    requestId: `r${index}`,
    status: 200,
    receivedAt: new Date(2026, 0, 1, 0, 0, index).toISOString(),
    entityId: String(index),
    fields: { stock: index, nested: { deep: true } },
    tags: ["hot"],
    enrichment: {},
  }));
  const model = buildOverlayModel(records, { title: "X-Ray", maxRows: 3 });
  assert.equal(model.rows.length, 3);
  assert.equal(model.total, 8);
  assert.equal(model.rows[0]?.entityId, "5");
  assert.equal(model.rows[0]?.fields[1]?.value, '{"deep":true}');
});
test("overlay script is a shadow-DOM panel with markers and escaped values", () => {
  const model = buildOverlayModel(
    [
      {
        ruleId: "inventory",
        url: "http://127.0.0.1/api/inventory",
        requestId: "r1",
        status: 200,
        receivedAt: /* @__PURE__ */ new Date().toISOString(),
        entityId: "</span><img src=x onerror=alert(1)>",
        fields: { stock: 2 },
        tags: ["<script>bad()</script>"],
        enrichment: {},
      },
    ],
    { title: "<img src=x onerror=alert(1)>", position: "bottom-left" },
  );
  const script = buildOverlayScript(model);
  assert.match(script, /attachShadow/);
  assert.match(script, /data-graft-xray/);
  assert.match(script, /window\.__graftXray/);
  assert.match(script, /bottom: 16px/);
  assert.doesNotMatch(script, /<img/);
  assert.doesNotMatch(script, /<script>/);
  assert.doesNotThrow(() => new Function(script));
});
test("inspector extracts already-received loopback JSON end to end", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        items: [{ id: 7, stock: 12, pricing: { cost: 99 }, internal: { score: 4 } }],
      }),
    );
  });
  const port = await listen(server);
  const cdp = new FakeCdp();
  const records = [];
  const inspector = new XrayInspector({
    cdp,
    config: parseXrayConfig(RULES),
    enrichment: { 7: { tag: "watched" } },
    onRecord: (record) => {
      records.push(record);
    },
  });
  try {
    await inspector.attach();
    assert.deepEqual(cdp.enabled, ["Network.enable"]);
    const url = `http://127.0.0.1:${port}/api/inventory?page=1`;
    cdp.bodyFor("req-1", url);
    const wait = inspector.waitForRecord(5e3);
    cdp.emit("Network.responseReceived", {
      requestId: "req-1",
      type: "XHR",
      response: { url, mimeType: "application/json", status: 200 },
    });
    const record = await wait;
    assert.equal(record.entityId, "7");
    assert.equal(record.fields.stock, 12);
    assert.deepEqual(record.tags, ["watched"]);
    assert.equal(records.length, 1);
    assert.deepEqual(cdp.fetched, ["req-1"]);
    const status = inspector.status();
    assert.equal(status.inspected, 1);
    assert.equal(status.records, 1);
    assert.equal(status.matched, 1);
    cdp.emit("Network.responseReceived", {
      requestId: "req-1",
      type: "XHR",
      response: { url, mimeType: "application/json", status: 200 },
    });
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 20));
    assert.equal(cdp.fetched.length, 1);
  } finally {
    inspector.detach();
    await closeServer(server);
  }
});
test("inspector skips unmatched URLs, non-JSON types, and unparseable bodies", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("not json");
  });
  const port = await listen(server);
  const cdp = new FakeCdp();
  const inspector = new XrayInspector({ cdp, config: parseXrayConfig(RULES) });
  try {
    await inspector.attach();
    cdp.emit("Network.responseReceived", {
      requestId: "other",
      type: "XHR",
      response: { url: `http://127.0.0.1:${port}/api/other`, mimeType: "application/json" },
    });
    cdp.emit("Network.responseReceived", {
      requestId: "html",
      type: "Document",
      response: { url: `http://127.0.0.1:${port}/api/inventory`, mimeType: "text/html" },
    });
    const bodyUrl = `http://127.0.0.1:${port}/api/inventory?bad=1`;
    cdp.bodyFor("bad-json", bodyUrl);
    cdp.emit("Network.responseReceived", {
      requestId: "bad-json",
      type: "Fetch",
      response: { url: bodyUrl, mimeType: "application/json" },
    });
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
    const status = inspector.status();
    assert.equal(status.matched, 2);
    assert.equal(status.skipped, 2);
    assert.equal(status.records, 0);
  } finally {
    inspector.detach();
    await closeServer(server);
  }
});
test("detaching fails pending record waits instead of hanging", async () => {
  const cdp = new FakeCdp();
  const inspector = new XrayInspector({ cdp, config: parseXrayConfig(RULES) });
  await inspector.attach();
  const wait = inspector.waitForRecord(5e3);
  inspector.detach();
  await assert.rejects(wait, /detached/);
});
test("config files are parsed from YAML without touching the network", () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-xray-"));
  const file = join(dir, "rules.yaml");
  writeFileSync(file, RULES);
  const loaded = loadXrayConfig(file);
  assert.equal(loaded.path, file);
  assert.equal(readFileSync(file, "utf8"), RULES);
});

test("export formats records as JSON, NDJSON, and CSV", () => {
  const records = [
    {
      ruleId: "inventory",
      url: "http://127.0.0.1/api/inventory?page=1",
      requestId: "r1",
      status: 200,
      receivedAt: "2026-01-01T00:00:00.000Z",
      entityId: "7",
      fields: { stock: 12, note: "a,b" },
      tags: ["hot", "priority"],
      enrichment: {},
    },
  ];
  const json = JSON.parse(exportXrayRecords(records, "json"));
  assert.equal(json[0].entityId, "7");
  const ndjson = exportXrayRecords(records, "ndjson").trim().split("\n");
  assert.equal(ndjson.length, 1);
  assert.equal(JSON.parse(ndjson[0]).ruleId, "inventory");
  const csv = exportXrayRecords(records, "csv").trim().split("\n");
  assert.equal(csv[0], "ruleId,url,requestId,status,receivedAt,entityId,tags,fields");
  assert.match(csv[1], /^inventory,http:\/\/127\.0\.0\.1\/api\/inventory\?page=1,r1,200,/);
  assert.match(csv[1], /"a,b"/);
  assert.equal(exportXrayRecords([], "ndjson"), "");
});
