// The Code Mode default surface: strictly browser_code and catalog_search; the older legacy
// surface behind --tools legacy (alias five), the browser data / history surface behind
// --tools data (alias memory), its footprint gate, per-client tokens, and the stdio surfaces
// (WebMCP still refused; Streamable HTTP is covered by mcp-http.test.mjs). A cell that needs the
// user waits in Chrome and then continues; there is no parked handle to resume.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CODE_SURFACE_TOOLS, LEGACY_SURFACE_TOOLS } from "../dist/mcp-code-mode.js";
import { mcpToolDocs } from "../dist/mcp-registry.js";
import { codeSurfaceCall } from "../dist/mcp-code-tools.js";
import {
  createToken,
  readTokens,
  requestToken,
  revokeToken,
  verifyToken,
} from "../dist/mcp-tokens.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const CODE = ["browser_code", "catalog_search"];
const FIVE = ["browser_code", "graft_find", "graft_call"];
const BUDGET = 3.5 * 1024;

function listTools(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "mcp", ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(tmpdir(), "graft-code-mcp-" + process.pid),
        SITE_TO_API_HOME: join(tmpdir(), "graft-code-mcp-sites-" + process.pid),
      },
    });
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      child.kill();
      resolve(JSON.parse(buffer.slice(0, index)).result.tools);
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
}

test("default tools/list is strictly browser_code and catalog_search, within 3.5 KB", async () => {
  const tools = await listTools([]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    CODE,
  );
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  assert.ok(bytes <= BUDGET, `tools/list is ${bytes} bytes, over ${BUDGET}`);
  assert.ok(Buffer.byteLength(JSON.stringify(CODE_SURFACE_TOOLS)) <= BUDGET);
});

test("--tools legacy (alias five) serves the older surface and --tools all is the full one", async () => {
  const explicit = await listTools(["--tools", "code"]);
  assert.deepEqual(
    explicit.map((tool) => tool.name),
    CODE,
    "--tools code is the default surface",
  );
  const legacy = await listTools(["--tools", "legacy"]);
  assert.deepEqual(
    legacy.map((tool) => tool.name),
    FIVE,
    "--tools legacy keeps the older surface reachable",
  );
  const five = await listTools(["--tools", "five"]);
  assert.deepEqual(
    five.map((tool) => tool.name),
    FIVE,
    "--tools five is an alias of legacy",
  );
  assert.ok(Buffer.byteLength(JSON.stringify(LEGACY_SURFACE_TOOLS)) <= BUDGET);
  const all = await listTools(["--tools", "all"]);
  const full = await listTools(["--surface", "full"]);
  assert.deepEqual(
    all.map((tool) => tool.name),
    full.map((tool) => tool.name),
    "--tools all and --surface full list the same tools",
  );
});

test("graft mcp --help tool docs are generated from the surface registry", () => {
  const result = spawnSync(process.execPath, [cli, "mcp", "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(mcpToolDocs()), "help embeds the registry-generated docs");
  for (const token of [
    "code: default: browser_code + catalog_search",
    "legacy (five)",
    "data (memory)",
    "browser data / history",
    "catalog_search",
    "memory_lookup",
  ])
    assert.ok(result.stdout.includes(token), `help names ${token}`);
});

test("graft mcp keeps its stdio surfaces and still refuses the removed WebMCP one", async () => {
  const full = await listTools(["--surface", "full"]);
  assert.ok(full.length > FIVE.length, "--surface full lists every browser and mapped tool");
  const memory = await listTools(["--memory"]);
  assert.deepEqual(
    memory.map((tool) => tool.name),
    ["memory_lookup", "memory_top", "memory_saved_sites"],
  );
  const data = await listTools(["--tools", "data"]);
  assert.deepEqual(
    data.map((tool) => tool.name),
    memory.map((tool) => tool.name),
    "--tools data is the browser data / history surface",
  );
  for (const flag of [["webmcp"]]) {
    const { status, stderr } = spawnSync(process.execPath, [cli, "mcp", ...flag], {
      encoding: "utf8",
      input: "",
    });
    assert.notEqual(status, 0, `${flag.join(" ")} is refused`);
    assert.match(stderr, /removed/);
  }
});

function codeSurfaceDeps(catalog = []) {
  return {
    graft: async () => {
      throw new Error("no daemon needed here");
    },
    catalog: () => catalog,
    catalogReady: async () => {},
    session: "test",
    callChat: async () => {
      throw new Error("no chat needed here");
    },
  };
}

const LAMP_TOOL = {
  name: "site__example_com__searchLamps",
  site: "example.com",
  kind: "operation",
  id: "searchLamps",
  effect: "read",
  description: "Search lamps (read).",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

test("catalog_search works on the code surface (the default MCP surface)", async () => {
  const found = await codeSurfaceCall(
    "catalog_search",
    { query: "lamps" },
    codeSurfaceDeps([LAMP_TOOL]),
  );
  assert.equal(found.isError, false, found.content?.[0]?.text);
  const matches = JSON.parse(found.content[0].text);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, "site__example_com__searchLamps");
  assert.equal(matches[0].effect, "read");
  assert.deepEqual(matches[0].inputSchema.properties.q, LAMP_TOOL.inputSchema.properties.q);
  assert.equal(matches[0].inputSchema.properties.intent.type, "string");
  assert.ok(!(matches[0].inputSchema.required ?? []).includes("intent"));
});

test("every tool advertised on the code and legacy surfaces is routable from codeSurfaceCall", async () => {
  const deps = codeSurfaceDeps([LAMP_TOOL]);
  const advertised = [
    ...new Set([...CODE_SURFACE_TOOLS, ...LEGACY_SURFACE_TOOLS].map((tool) => tool.name)),
  ];
  assert.ok(advertised.includes("catalog_search"), "the advertised list includes catalog_search");
  for (const name of advertised) {
    const args = name === "catalog_search" || name === "graft_find" ? { query: "lamps" } : {};
    const result = await codeSurfaceCall(name, args, deps);
    const text = result?.content?.[0]?.text ?? "";
    assert.notEqual(
      text,
      `Unknown tool ${name}`,
      `${name} is advertised on the code/legacy surface but codeSurfaceCall cannot route it`,
    );
  }
});

test("client tokens: hashed at rest in a 0600 file, verified, revoked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tokens-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = await createToken("agent-one", dir);
  assert.match(token, /^graft_mcp_/);
  const saved = await readTokens(dir);
  assert.equal(saved.length, 1);
  assert.ok(!JSON.stringify(saved).includes(token), "the token itself is never stored");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dir, "mcp-tokens.json"))).mode & 0o777, 0o600);
  }
  assert.equal(await verifyToken(token, dir), "agent-one");
  assert.equal(await verifyToken(token + "x", dir), undefined);
  assert.equal(await verifyToken("nope", dir), undefined);
  assert.equal(requestToken({ authorization: `Bearer ${token}` }), token);
  assert.equal(requestToken({ "x-graft-token": token }), token);
  assert.equal(await revokeToken("agent-one", dir), true);
  assert.equal(await verifyToken(token, dir), undefined);
});

test("browser_code advertises optional timeoutMs on both code and legacy surfaces", () => {
  for (const tools of [CODE_SURFACE_TOOLS, LEGACY_SURFACE_TOOLS]) {
    const browserCode = tools.find((tool) => tool.name === "browser_code");
    const timeout = browserCode.inputSchema.properties.timeoutMs;
    assert.equal(timeout.type, "integer");
    assert.equal(timeout.minimum, 1000);
    assert.equal(timeout.maximum, 600000);
    assert.match(timeout.description, /60000/);
  }
});
