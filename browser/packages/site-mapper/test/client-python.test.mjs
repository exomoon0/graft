// graft compile --lang py: a zero-dependency Python 3 SDK (stdlib urllib + TypedDicts) backed
// by graft auth-proxy. The generated file must be syntax-valid, embed no secret, take its proxy
// URL and token from arguments/environment, and refuse unproven writes like the TS client.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generatePythonClient, pickPythonOrigin, pyType, snakeName } from "../dist/index.js";

function operation(overrides) {
  return {
    id: "listProducts",
    method: "GET",
    origin: "https://example.com",
    path: "/api/products",
    kind: "rest",
    params: [],
    responses: { 200: { mime: "application/json" } },
    role: "read",
    security: [],
    dependencies: [],
    confidence: 0.9,
    bucket: "high",
    flags: [],
    sampleCount: 1,
    sources: [],
    pageUrls: [],
    samples: [
      { url: "https://example.com/api/products", method: "GET", status: 200, requestHeaders: {} },
    ],
    ...overrides,
  };
}

function fixtureModel() {
  return {
    version: 1,
    site: "example.com",
    title: "Example",
    generatedAt: "2026-01-01T00:00:00.000Z",
    origins: ["https://example.com"],
    security: [],
    components: {
      Product: {
        type: "object",
        required: ["id", "name"],
        properties: {
          id: { type: "integer" },
          name: { type: "string" },
          price: { type: "number" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
    operations: [
      operation({
        id: "listProducts",
        params: [
          { name: "q", in: "query", required: false, schema: { type: "string" } },
          { name: "limit", in: "query", required: false, schema: { type: "integer" } },
          { name: "cursor", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          200: {
            mime: "application/json",
            schema: {
              type: "object",
              required: ["items"],
              properties: {
                items: { type: "array", items: { $ref: "#/components/schemas/Product" } },
                nextCursor: { type: "string" },
              },
            },
          },
        },
        pagination: {
          style: "cursor",
          param: "query:cursor",
          nextPointer: "/nextCursor",
          itemsPointer: "/items",
        },
      }),
      operation({
        id: "getProduct",
        path: "/api/products/{productId}",
        params: [{ name: "productId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { mime: "application/json", schema: { $ref: "#/components/schemas/Product" } },
        },
      }),
      operation({
        id: "createProduct",
        method: "POST",
        role: "action",
        requestBody: {
          mime: "application/json",
          schema: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" }, price: { type: "number" } },
          },
        },
        samples: [],
      }),
    ],
    pages: [],
    channels: [],
    noise: [],
    stats: { exchanges: 3, kept: 3, captures: [] },
  };
}

test("python type mapping and snake_case names", () => {
  assert.equal(pyType({ type: "integer" }), "int");
  assert.equal(pyType({ type: "number" }), "float");
  assert.equal(pyType({ type: "array", items: { type: "string" } }), "List[str]");
  assert.equal(pyType({ $ref: "#/components/schemas/Product" }), "Product");
  assert.equal(pyType({ type: "string", enum: ["a", "b"] }), 'Literal["a", "b"]');
  assert.equal(pyType({ type: ["string", "null"] }), "Optional[str]");
  assert.equal(pyType({ type: "object" }), "Dict[str, Any]");
  assert.equal(
    pyType({ anyOf: [{ type: "object" }, { type: "array", items: { type: "integer" } }] }),
    "Union[Dict[str, Any], List[int]]",
  );
  assert.equal(snakeName("listProducts"), "list_products");
  assert.equal(snakeName("getURLPath"), "get_url_path");
  assert.equal(snakeName("class"), "class_");
});

async function runWiringProbe(t, source) {
  const dir = await mkdtemp(join(tmpdir(), "graft-py-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "example_client.py");
  await writeFile(file, source);

  const compile = spawnSync("python3", ["-m", "py_compile", file], { encoding: "utf8" });
  assert.equal(compile.status, 0, compile.stderr);

  const script = join(dir, "probe.py");
  await writeFile(
    script,
    [
      "import importlib.util, json, os, sys",
      "from urllib.parse import unquote, urlparse",
      "spec = importlib.util.spec_from_file_location('example_client', sys.argv[1])",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "",
      "def make_body(payload):",
      "    return json.dumps(payload).encode()",
      "",
      "class FakeResponse:",
      "    status = 200",
      "    headers = {'Content-Type': 'application/json'}",
      "    def read(self):",
      "        return make_body({'items': [{'id': 1, 'name': 'lamp'}], 'nextCursor': 'c2'})",
      "    def __enter__(self):",
      "        return self",
      "    def __exit__(self, *exc):",
      "        return False",
      "",
      "calls = []",
      "def fake_urlopen(request, timeout=None):",
      "    calls.append({'url': request.full_url, 'method': request.get_method(),",
      "                  'auth': request.headers.get('Authorization'),",
      "                  'data': request.data.decode() if request.data else None})",
      "    return FakeResponse()",
      "mod.urlopen = fake_urlopen",
      "",
      "result = {}",
      "env_client = mod.ExampleComClient()",
      "result['env_proxy'] = env_client.proxy_url",
      "result['env_origin'] = env_client.origin",
      "listing = env_client.list_products(q='lamp', limit=2)",
      "result['listing'] = listing",
      "explicit = mod.create_example_com('http://127.0.0.1:9999/', 'explicit-token')",
      "explicit.get_product('a b')",
      "result['explicit_proxy'] = explicit.proxy_url",
      "try:",
      "    env_client.create_product(body={'name': 'x'})",
      "    result['write'] = 'sent'",
      "except RuntimeError as error:",
      "    result['write'] = str(error)",
      "result['calls'] = calls",
      "for call in calls:",
      "    call['target'] = unquote(urlparse(call['url']).path[1:])",
      "print(json.dumps(result))",
      "",
    ].join("\n"),
  );
  const probe = spawnSync("python3", [script, file], {
    encoding: "utf8",
    env: { ...process.env, GRAFT_TOKEN: "env-token-123", GRAFT_AUTH_PROXY_URL: "" },
  });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  return result;
}

test("hyphenated keys use functional TypedDict and the client still compiles", async (t) => {
  const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (python.error?.code === "ENOENT") {
    t.skip("python3 not available");
    return;
  }
  const model = fixtureModel();
  model.components.Widget = {
    type: "object",
    properties: {
      "x-super-properties": { type: "string" },
      "display-name": { type: "string" },
      plain: { type: "integer" },
    },
  };
  const client = generatePythonClient(model);
  // Any non-identifier field forces the functional form for that TypedDict...
  assert.match(client.source, /Widget = TypedDict\("Widget", \{/);
  assert.match(client.source, /"x-super-properties": str,/);
  assert.match(client.source, /"display-name": str,/);
  // ...while all-identifier TypedDicts keep the readable class syntax.
  assert.match(client.source, /class Product\(TypedDict/);
  assert.ok(!/^class Widget/m.test(client.source));
  // And it must actually be valid Python (this is what discord.com.py broke).
  const dir = await mkdtemp(join(tmpdir(), "graft-py-hyphen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "widget.py");
  await writeFile(file, client.source);
  const compile = spawnSync("python3", ["-m", "py_compile", file], { encoding: "utf8" });
  assert.equal(compile.status, 0, compile.stderr);
});

test("module-level type aliases are Python 3.9-safe (no PEP 604 unions, no builtin generics)", async (t) => {
  const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (python.error?.code === "ENOENT") {
    t.skip("python3 not available");
    return;
  }
  const model = fixtureModel();
  // A component and a response that are bare unions/aliases: emitted as module-level
  // assignments, which Python evaluates at import (the 3.9 crash this guards).
  model.components.Widget = {
    anyOf: [{ type: "object" }, { type: "array", items: { type: "string" } }],
  };
  model.operations[1].responses = {
    200: {
      mime: "application/json",
      schema: {
        anyOf: [{ $ref: "#/components/schemas/Product" }, { type: "null" }],
      },
    },
  };
  const client = generatePythonClient(model);
  assert.match(client.source, /^Widget = Union\[Dict\[str, Any\], List\[str\]\]$/m);
  assert.match(client.source, /^GetProductResponse = Optional\[Product\]$/m);
  // No top-level assignment carries a `|` union or a builtin-generic subscript.
  for (const line of client.source.split("\n")) {
    if (/^[A-Za-z_]\w* = /.test(line)) {
      assert.ok(!line.includes(" | "), `no module-level | union: ${line}`);
      assert.ok(!/\b(list|dict|tuple)\[/.test(line), `no builtin generic: ${line}`);
    }
  }
  // The module must actually import and run on this interpreter (3.9 on the gauntlet Mac).
  const dir = await mkdtemp(join(tmpdir(), "graft-py39-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "widget39.py");
  await writeFile(file, client.source);
  const run = spawnSync(
    "python3",
    [
      "-c",
      "import importlib.util,sys; s=importlib.util.spec_from_file_location('w',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.Widget, m.GetProductResponse)",
      file,
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.length > 0);
});

test("ORIGIN picks the site API origin, never a cdn/static asset host", () => {
  const model = fixtureModel();
  model.site = "discord.com";
  model.origins = [
    "https://cdn.discordapp.com",
    "https://discord.com",
    "https://static.example.net",
  ];
  model.operations = model.operations.map((op) => ({ ...op, origin: "https://discord.com" }));
  assert.equal(pickPythonOrigin(model), "https://discord.com");
  const client = generatePythonClient(model);
  assert.match(client.source, /^ORIGIN = "https:\/\/discord\.com"$/m);
  assert.ok(!/^ORIGIN = "https:\/\/cdn\./m.test(client.source));
  // Only asset origins recorded: fall back to the site apex, never the asset host.
  model.origins = ["https://cdn.discordapp.com"];
  assert.equal(pickPythonOrigin(model), "https://discord.com");
});

test("the python SDK is stdlib-only, typed, secret-free and proves its wiring", async (t) => {
  const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (python.error?.code === "ENOENT") {
    t.skip("python3 not available");
    return;
  }
  const client = generatePythonClient(fixtureModel());
  assert.equal(client.firstRead, "listProducts");
  assert.doesNotMatch(client.source, /graft_mcp_[A-Za-z0-9]/, "no token embedded");
  assert.doesNotMatch(client.source, /^\s*import\s+(?!json|os|__future__)/m);
  assert.match(client.source, /from urllib\.request import Request, urlopen/);
  assert.match(client.source, /from urllib\.parse import quote, urlencode/);
  assert.match(client.source, /class ListProductsParams\(TypedDict/);
  assert.match(client.source, /class ListProductsResponse\(TypedDict/);
  assert.match(client.source, /class CreateProductBody\(TypedDict/);
  assert.match(client.source, /class Product\(TypedDict/);
  assert.match(
    client.source,
    /def list_products\(self, q: Optional\[str\] = None, limit: Optional\[int\] = None/,
  );
  assert.match(client.source, /def get_product\(self, product_id: str\) -> GetProductResponse:/);
  assert.match(client.source, /def paginate_list_products\(/);
  assert.match(client.source, /GRAFT_AUTH_PROXY_URL/);
  assert.match(client.source, /GRAFT_TOKEN/);
  assert.match(client.source, /127\.0\.0\.1:4792/);
  assert.match(client.source, /_NOT_PROVEN = frozenset\(\["createProduct"\]\)/);

  const result = await runWiringProbe(t, client.source);
  assert.equal(result.env_proxy, "http://127.0.0.1:4792");
  assert.equal(result.env_origin, "https://example.com");
  assert.equal(result.listing.items[0].name, "lamp");
  assert.equal(result.calls.length, 2, "the unproven write never reached urlopen");
  assert.equal(result.calls[0].auth, "Bearer env-token-123");
  assert.equal(result.calls[0].method, "GET");
  assert.equal(result.calls[0].target, "https://example.com/api/products?q=lamp&limit=2");
  assert.equal(result.calls[1].auth, "Bearer explicit-token");
  assert.equal(result.calls[1].target, "https://example.com/api/products/a%20b");
  assert.equal(result.explicit_proxy, "http://127.0.0.1:9999");
  assert.match(result.write, /NOT_PROVEN.*createProduct/);
});
