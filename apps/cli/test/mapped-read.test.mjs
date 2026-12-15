// The restricted mapped-read surface (`graft mcp --mapped-read`): only granted mapped read
// operations for the server's trusted principal are listed or run — no browser_code or any
// arbitrary browser tool — with bounded params, immediate revocation, expiry and spoofed
// caller principals refused. Pure node: fake runOperation/effectOf at module level, a
// seeded fake mapped site (SITE_TO_API_HOME) for the CLI grant-time read check, and a stdio
// spawn that only exercises listing/refusals (never a real mapped call or browser).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkMappedReadGrant,
  grantMappedRead,
  loadMappedReadGrants,
  revokeMappedReadGrant,
} from "@graft/location";
import { mappedReadCall, mappedReadToolName, mappedReadTools } from "../dist/mcp-mapped.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const BOUNDS = {
  allowedKeys: ["orderId", "limit", "tags"],
  params: {
    orderId: { type: "string", maxLength: 16 },
    limit: { type: "number", min: 1, max: 100 },
    tags: { type: "array", maxItems: 3, itemType: "string", itemMaxLength: 8 },
  },
};
const TOOL = mappedReadToolName("shop.example.com", "orderStatus");
const BROWSER_TOOLS = [
  "browser_code",
  "browser_tabs",
  "browser_context",
  "crawl",
  "site_mapper",
  "browser_action",
  "graft_call",
  "catalog_search",
  "memory_lookup",
];

async function tempDir(t, prefix = "graft-mapped-read-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDeps(dir, overrides = {}) {
  const calls = [];
  const deps = {
    dataDir: dir,
    trustedPrincipal: "agent1",
    effectOf: async () => "read",
    runOperation: async (site, operation, params) => {
      calls.push({ site, operation, params });
      return { status: "shipped" };
    },
    ...overrides,
  };
  return { calls, deps };
}

async function seedSite(home) {
  const dir = join(home, "registry", "sites", "shop.example.com");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "model.json"),
    JSON.stringify({
      site: "shop.example.com",
      generatedAt: "2026-01-01T00:00:00.000Z",
      operations: [
        {
          id: "orderStatus",
          method: "GET",
          path: "/api/orders/{orderId}",
          summary: "order status",
        },
        {
          id: "cancelOrder",
          method: "POST",
          path: "/api/orders/cancel",
          summary: "cancel an order",
        },
      ],
    }),
    "utf8",
  );
  return join(home, "registry");
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("the surface lists exactly the granted operation, bounded, and no browser tool", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  const { deps } = fakeDeps(dir);
  const tools = await mappedReadTools(deps);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [TOOL],
  );
  for (const name of BROWSER_TOOLS) assert.ok(!tools.some((tool) => tool.name === name), name);
  const schema = tools[0].inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.orderId.maxLength, 16);
  assert.equal(schema.properties.limit.maximum, 100);
  assert.equal(schema.properties.tags.maxItems, 3);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  // Another principal sees nothing.
  assert.deepEqual(await mappedReadTools(fakeDeps(dir, { trustedPrincipal: "mallory" }).deps), []);
});

test("happy path: in-bounds params run the granted read operation, and only it", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  const { calls, deps } = fakeDeps(dir);
  const result = await mappedReadCall(TOOL, { orderId: "A-1", limit: 5 }, deps);
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /shipped/);
  assert.deepEqual(calls, [
    { site: "shop.example.com", operation: "orderStatus", params: { orderId: "A-1", limit: 5 } },
  ]);
});

test("wrong host, wrong operation and arbitrary browser tools are all refused without running", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  const { calls, deps } = fakeDeps(dir);
  const forged = [
    mappedReadToolName("other.example.com", "orderStatus"),
    mappedReadToolName("shop.example.com", "listOrders"),
    ...BROWSER_TOOLS,
  ];
  for (const name of forged) {
    const result = await mappedReadCall(name, { code: "return 1", orderId: "A-1" }, deps);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /not available/, name);
  }
  assert.deepEqual(calls, [], "nothing ran for any refused name");
});

test("out-of-bounds and extra parameters are denied on the surface and never run", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  const { calls, deps } = fakeDeps(dir);
  const cases = [
    [{ orderId: "x".repeat(17) }, /PARAM_OUT_OF_BOUNDS/],
    [{ orderId: "A-1", limit: 1000 }, /PARAM_OUT_OF_BOUNDS/],
    [{ orderId: "A-1", tags: ["a", "b", "c", "d"] }, /PARAM_OUT_OF_BOUNDS/],
    [{ orderId: "A-1", surprise: 1 }, /UNKNOWN_PARAM/],
    [{ orderId: "A-1", limit: "many" }, /PARAM_TYPE_MISMATCH/],
  ];
  for (const [args, pattern] of cases) {
    const result = await mappedReadCall(TOOL, args, deps);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, pattern);
  }
  assert.deepEqual(calls, []);
});

test("revoked grants stop working at once and expired grants are denied and unlisted", async (t) => {
  const dir = await tempDir(t);
  const start = 1_700_000_000_000;
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      ttlSeconds: 60,
      now: () => start,
      paramBounds: BOUNDS,
    },
    dir,
  );
  const live = fakeDeps(dir, { now: () => start + 1_000 });
  assert.equal((await mappedReadCall(TOOL, { orderId: "A-1" }, live.deps)).isError, false);
  const late = fakeDeps(dir, { now: () => start + 61_000 });
  const expired = await mappedReadCall(TOOL, { orderId: "A-1" }, late.deps);
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /GRANT_EXPIRED/);
  assert.deepEqual(await mappedReadTools(late.deps), []);
  assert.deepEqual(late.calls, []);

  const now2 = fakeDeps(dir, { now: () => start + 1_000 });
  await revokeMappedReadGrant(
    { user: "agent1", site: "shop.example.com", operation: "orderStatus" },
    dir,
  );
  const afterRevoke = await mappedReadCall(TOOL, { orderId: "A-1" }, now2.deps);
  assert.equal(afterRevoke.isError, true);
  assert.match(afterRevoke.content[0].text, /not available/);
  assert.deepEqual(now2.calls, [], "revocation took effect on the very next call");
});

test("a spoofed caller username is refused; only the operator-configured principal counts", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  // (a) The trusted principal IS agent1, but the call names a principal argument: refused.
  const named = fakeDeps(dir);
  const spoof1 = await mappedReadCall(TOOL, { orderId: "A-1", user: "victim" }, named.deps);
  assert.equal(spoof1.isError, true);
  assert.match(spoof1.content[0].text, /caller-supplied "user" is refused/);
  assert.deepEqual(named.calls, []);
  // (b) The trusted principal is not agent1, but the call claims to be: refused both ways.
  const other = fakeDeps(dir, { trustedPrincipal: "mallory" });
  const spoof2 = await mappedReadCall(TOOL, { orderId: "A-1", user: "agent1" }, other.deps);
  assert.equal(spoof2.isError, true);
  assert.match(spoof2.content[0].text, /caller-supplied "user" is refused/);
  const unnamed = await mappedReadCall(TOOL, { orderId: "A-1" }, other.deps);
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.content[0].text, /not available/);
  assert.deepEqual(other.calls, []);
  // The principal file beside the store resolves the same way in the surface deps.
  await writeFile(
    join(dir, "grant-principal.json"),
    JSON.stringify({ principal: "agent1" }),
    "utf8",
  );
  const fromFile = fakeDeps(dir, { trustedPrincipal: undefined, env: {} });
  const result = await mappedReadCall(TOOL, { orderId: "A-1" }, fromFile.deps);
  assert.equal(result.isError, false, result.content[0].text);
});

test("writes are refused at run time too, even under a read grant", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
  const asWrite = fakeDeps(dir, { effectOf: async () => "write" });
  const refused = await mappedReadCall(TOOL, { orderId: "A-1" }, asWrite.deps);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /not a read/);
  assert.deepEqual(asWrite.calls, []);
  const gone = fakeDeps(dir, {
    effectOf: async () => {
      throw new Error("shop.example.com has no operation orderStatus");
    },
  });
  const refused2 = await mappedReadCall(TOOL, { orderId: "A-1" }, gone.deps);
  assert.equal(refused2.isError, true);
  assert.deepEqual(gone.calls, []);
});

test("CLI: grant mapped verifies a real read, persists, lists, and revokes", async (t) => {
  const home = await tempDir(t, "graft-mapped-cli-");
  const siteHome = await seedSite(home);
  const dataDir = join(home, "data");
  const env = {
    ...process.env,
    GRAFT_DATA_DIR: dataDir,
    SITE_TO_API_HOME: siteHome,
    GRAFT_GRANT_PRINCIPAL: "agent1",
  };
  const granted = await runCli(
    [
      "permissions",
      "grant",
      "mapped",
      "--site",
      "shop.example.com",
      "--op",
      "orderStatus",
      "--user",
      "agent1",
      "--param-keys",
      "orderId,limit",
      "--param-max",
      "orderId:string:16,limit:number:1:100",
      "--json",
    ],
    env,
  );
  assert.equal(granted.code, 0, granted.stderr + granted.stdout);
  const grant = JSON.parse(granted.stdout.trim());
  assert.equal(grant.kind, "mapped-read");
  assert.equal(grant.site, "shop.example.com");
  assert.equal(grant.operation, "orderStatus");
  assert.equal(grant.effect, "read");
  assert.deepEqual(grant.paramBounds.allowedKeys, ["orderId", "limit"]);
  assert.equal(grant.paramBounds.params.orderId.maxLength, 16);
  assert.equal(grant.paramBounds.params.limit.max, 100);

  const listed = await runCli(["permissions", "list", "--user", "agent1", "--json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout.trim()).map((entry) => entry.id),
    [grant.id],
  );
  // Persisted for a fresh reader process (this test process is a different reader).
  const persisted = await checkMappedReadGrant(
    {
      trustedPrincipal: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      params: { orderId: "A-1" },
    },
    dataDir,
  );
  assert.equal(persisted.ok, true, JSON.stringify(persisted));

  const revoked = await runCli(
    [
      "permissions",
      "revoke",
      "mapped",
      "--site",
      "shop.example.com",
      "--op",
      "orderStatus",
      "--user",
      "agent1",
    ],
    env,
  );
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.match(revoked.stdout, /Revoked orderStatus on shop\.example\.com for agent1/);
  assert.equal(
    (
      await checkMappedReadGrant(
        {
          trustedPrincipal: "agent1",
          site: "shop.example.com",
          operation: "orderStatus",
          params: { orderId: "A-1" },
        },
        dataDir,
      )
    ).ok,
    false,
  );
  const revokedAgain = await runCli(
    [
      "permissions",
      "revoke",
      "mapped",
      "--site",
      "shop.example.com",
      "--op",
      "orderStatus",
      "--user",
      "agent1",
    ],
    env,
  );
  assert.equal(revokedAgain.code, 1);
});

test("CLI: writes cannot be granted — not by effect flag, not by a write operation", async (t) => {
  const home = await tempDir(t, "graft-mapped-cli-write-");
  const siteHome = await seedSite(home);
  const dataDir = join(home, "data");
  const env = { ...process.env, GRAFT_DATA_DIR: dataDir, SITE_TO_API_HOME: siteHome };
  const byFlag = await runCli(
    [
      "permissions",
      "grant",
      "mapped",
      "--site",
      "shop.example.com",
      "--op",
      "orderStatus",
      "--user",
      "agent1",
      "--effect",
      "write",
    ],
    env,
  );
  assert.notEqual(byFlag.code, 0);
  assert.match(byFlag.stderr + byFlag.stdout, /only "read"/);
  const byOperation = await runCli(
    [
      "permissions",
      "grant",
      "mapped",
      "--site",
      "shop.example.com",
      "--op",
      "cancelOrder",
      "--user",
      "agent1",
    ],
    env,
  );
  assert.notEqual(byOperation.code, 0);
  assert.match(byOperation.stderr + byOperation.stdout, /not a read operation/);
  const unmapped = await runCli(
    [
      "permissions",
      "grant",
      "mapped",
      "--site",
      "nope.example.com",
      "--op",
      "orderStatus",
      "--user",
      "agent1",
    ],
    env,
  );
  assert.notEqual(unmapped.code, 0);
  assert.match(unmapped.stderr + unmapped.stdout, /not mapped yet/);
  assert.deepEqual(await loadMappedReadGrants(dataDir), [], "no refused grant was stored");
});

test("stdio graft mcp --mapped-read lists only the granted tool and refuses browser tools", async (t) => {
  const home = await tempDir(t, "graft-mapped-stdio-");
  const siteHome = await seedSite(home);
  const dataDir = join(home, "data");
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dataDir,
  );
  const child = spawn(process.execPath, [cli, "mcp", "--mapped-read"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GRAFT_DATA_DIR: dataDir,
      SITE_TO_API_HOME: siteHome,
      GRAFT_GRANT_PRINCIPAL: "agent1",
    },
  });
  t.after(() => child.kill("SIGKILL"));
  const pending = new Map();
  let buffer = "";
  let next = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter(message);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const listed = await request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [TOOL]);
  for (const name of BROWSER_TOOLS) assert.ok(!names.includes(name), name);

  const browser = await request("tools/call", {
    name: "browser_code",
    arguments: { code: "return 1" },
  });
  assert.equal(browser.result.isError, true, JSON.stringify(browser.result));
  assert.match(browser.result.content[0].text, /not available/);

  const outOfBounds = await request("tools/call", {
    name: TOOL,
    arguments: { orderId: "x".repeat(17) },
  });
  assert.equal(outOfBounds.result.isError, true, JSON.stringify(outOfBounds.result));
  assert.match(outOfBounds.result.content[0].text, /PARAM_OUT_OF_BOUNDS/);
});
