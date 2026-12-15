// Auth-proxy account isolation: an explicit --browser is resolved per request (disconnected,
// unknown or ambiguous refuses before upstream), cache keys and sender sessions are scoped by
// browser identity (Account A and Account B on the same endpoint never share a reply), unknown
// identity or caller cookies bypass the cache, and mapped reads refuse without running when
// their operator-configured browser cannot be resolved. Stub senders only — no browser.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { grantMappedRead } from "@graft/location";
import { ExplicitBrowserError, resolveExplicitBrowser } from "../dist/browser-selection.js";
import { parseAllowlist, startAuthProxy } from "../dist/auth-proxy.js";
import { authProxySessionFor } from "../dist/auth-proxy-cmd.js";
import { cacheableResponse, FileHttpCache } from "../dist/http-cache.js";
import { mappedReadCall, mappedReadToolName } from "../dist/mcp-mapped.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const TOKEN = "good-token";
const A = { clientInstanceId: "aaaaaaaa-1111-4000-8000-000000000001", name: "work" };
const B = { clientInstanceId: "bbbbbbbb-2222-4000-8000-000000000002", name: "personal" };

async function tempCache(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-auth-account-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new FileHttpCache({ filePath: join(dir, "cache.json"), defaultTtlMs: 60_000 });
}

/** A proxy whose sender echoes the identity it was handed, so bleed is visible in the body. */
async function startAccountProxy(t, { browserIdentity, requireBrowser = true, cache } = {}) {
  const calls = [];
  const server = await startAuthProxy({
    allow: parseAllowlist("example.com"),
    authorize: async (token) => token === TOKEN,
    port: 0,
    send: async (request) => {
      calls.push(request);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ identity: request.browserIdentity ?? "none", url: request.url }),
      };
    },
    ...(browserIdentity ? { browserIdentity } : {}),
    requireBrowser,
    ...(cache ? { cache } : {}),
  });
  t.after(() => server.close());
  return { server, calls };
}

const get = (server, path = "https://example.com/api", headers = {}) =>
  fetch(`${server.url}/${path}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });

function rawGet(server, headers) {
  const { port } = new URL(server.url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/https://example.com/api", headers },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// --- explicit browser resolution ---------------------------------------------------

test("resolveExplicitBrowser: requested matches by name, id and id prefix", () => {
  const connected = [A, B];
  for (const requested of ["work", A.clientInstanceId, "aaaaaaaa"]) {
    const resolved = resolveExplicitBrowser({ requested, connected });
    assert.equal(resolved.identity, A.clientInstanceId, requested);
    assert.equal(resolved.name, "work");
  }
});

test("resolveExplicitBrowser: unknown/disconnected and ambiguous fail closed, never fall back", () => {
  assert.throws(
    () => resolveExplicitBrowser({ requested: "gone", connected: [A, B] }),
    (error) =>
      error instanceof ExplicitBrowserError && /disconnected or unknown/.test(error.message),
  );
  assert.throws(
    () => resolveExplicitBrowser({ requested: "gone", connected: [] }),
    /No connected browser matches/,
  );
  assert.throws(
    () => resolveExplicitBrowser({ connected: [A, B] }),
    /Several browsers are connected.*will not guess/,
  );
  assert.throws(() => resolveExplicitBrowser({ connected: [] }), /No browser is connected/);
  assert.throws(
    () => resolveExplicitBrowser({ requested: "", connected: [A], requireExplicit: true }),
    /needs an explicit browser/,
  );
  // An id prefix shared by two browsers is ambiguous, not a guess.
  const twin = { clientInstanceId: `${A.clientInstanceId.slice(0, 8)}-9999`, name: "work2" };
  assert.throws(
    () =>
      resolveExplicitBrowser({ requested: A.clientInstanceId.slice(0, 8), connected: [A, twin] }),
    /ambiguous/,
  );
  // The unambiguous single browser still resolves without an explicit request.
  assert.equal(resolveExplicitBrowser({ connected: [A] }).identity, A.clientInstanceId);
});

// --- cache/session account isolation ----------------------------------------------

test("Account A and Account B on the same endpoint never share a cached reply", async (t) => {
  const cache = await tempCache(t);
  let current = A;
  const { server, calls } = await startAccountProxy(t, {
    cache,
    browserIdentity: async () => ({
      identity: current.clientInstanceId,
      clientInstanceId: current.clientInstanceId,
      name: current.name,
    }),
  });

  const firstA = await get(server);
  assert.equal(firstA.headers.get("x-graft-cache"), "miss");
  assert.equal((await firstA.json()).identity, A.clientInstanceId);

  const hitA = await get(server);
  assert.equal(hitA.headers.get("x-graft-cache"), "hit");
  assert.equal((await hitA.json()).identity, A.clientInstanceId);
  assert.equal(calls.length, 1, "A's repeat read came from cache");

  current = B; // account change mid-run: same endpoint, different browser identity
  const firstB = await get(server);
  assert.equal(firstB.headers.get("x-graft-cache"), "miss", "B never sees A's cached reply");
  assert.equal((await firstB.json()).identity, B.clientInstanceId);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].browserIdentity, B.clientInstanceId);
  assert.equal(calls[1].browserClientInstanceId, B.clientInstanceId);

  current = A; // switching back: A's own entry is still there, scoped to A
  const againA = await get(server);
  assert.equal(againA.headers.get("x-graft-cache"), "hit");
  assert.equal((await againA.json()).identity, A.clientInstanceId);
  assert.equal(calls.length, 2, "no upstream call for A's scoped hit");
});

test("sender sessions are scoped by browser identity", () => {
  assert.equal(authProxySessionFor(A.clientInstanceId), authProxySessionFor(A.clientInstanceId));
  assert.notEqual(authProxySessionFor(A.clientInstanceId), authProxySessionFor(B.clientInstanceId));
  assert.match(authProxySessionFor(A.clientInstanceId), /^auth-proxy-[0-9a-f]{12}$/);
});

test("disconnected/unknown/ambiguous browser refuses before upstream (sender never called)", async (t) => {
  const cache = await tempCache(t);
  let mode = "ok";
  const { server, calls } = await startAccountProxy(t, {
    cache,
    browserIdentity: async () => {
      if (mode === "gone") return resolveExplicitBrowser({ requested: "work", connected: [] });
      if (mode === "ambiguous")
        return resolveExplicitBrowser({ connected: [A, B], requireExplicit: true });
      if (mode === "none") return undefined;
      return { identity: A.clientInstanceId, clientInstanceId: A.clientInstanceId };
    },
  });

  const ok = await get(server);
  assert.equal(ok.status, 200);
  await ok.text();
  assert.equal(calls.length, 1);

  for (const failing of ["gone", "ambiguous", "none"]) {
    mode = failing;
    const refused = await get(server, "https://example.com/other");
    assert.equal(refused.status, 502, failing);
    assert.match(await refused.text(), /browser|no explicit/i);
    assert.equal(calls.length, 1, `${failing}: sender never called`);
  }
});

test("unknown identity bypasses the cache entirely (no read, no write) when browser not required", async (t) => {
  const cache = await tempCache(t);
  const { server, calls } = await startAccountProxy(t, {
    cache,
    requireBrowser: false,
    browserIdentity: async () => undefined,
  });
  const one = await get(server);
  assert.equal(one.status, 200);
  assert.equal(one.headers.get("x-graft-cache"), null, "no cache state without identity");
  await one.text();
  const two = await get(server);
  assert.equal(two.status, 200);
  await two.text();
  assert.equal(calls.length, 2, "every read reached upstream");
});

test("caller Cookie headers bypass the cache even with a resolved identity", async (t) => {
  const cache = await tempCache(t);
  const { server, calls } = await startAccountProxy(t, {
    cache,
    browserIdentity: async () => ({
      identity: A.clientInstanceId,
      clientInstanceId: A.clientInstanceId,
    }),
  });
  const prime = await get(server);
  assert.equal(prime.headers.get("x-graft-cache"), "miss");
  await prime.text();
  const withCookie = await rawGet(server, {
    authorization: `Bearer ${TOKEN}`,
    cookie: "session=caller-supplied",
  });
  assert.equal(withCookie.status, 200);
  assert.equal(withCookie.headers["x-graft-cache"], undefined, "cookie traffic never hits cache");
  assert.equal(calls.length, 2, "cookie request reached upstream");
  assert.equal(calls.at(-1).headers.cookie, undefined, "caller cookie never forwarded");
});

test("identity-varying responses are never cacheable", () => {
  assert.equal(cacheableResponse(200, { vary: "*" }), false);
  assert.equal(cacheableResponse(200, { vary: "Authorization" }), false);
  assert.equal(cacheableResponse(200, { Vary: "Accept-Encoding, Cookie" }), false);
  assert.equal(cacheableResponse(200, { vary: "Accept-Language" }), true);
  assert.equal(cacheableResponse(200, { "cache-control": "private" }), false);
});

test("graft auth-proxy without --browser refuses to start (no silent fallback)", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-auth-no-browser-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { status, stderr } = spawnSync(
    process.execPath,
    [cli, "auth-proxy", "--allow", "example.com"],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "sites"),
      },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /explicit browser: --browser <name>/);
});

// --- mapped-read explicit browser ---------------------------------------------------

const BOUNDS = {
  allowedKeys: ["orderId"],
  params: { orderId: { type: "string", maxLength: 16 } },
};
const TOOL = mappedReadToolName("shop.example.com", "orderStatus");

async function mappedSetup(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "graft-mapped-account-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

test("mapped reads run only in the operator-configured browser; a gone browser refuses without running", async (t) => {
  let connected = [A, B];
  const { calls, deps } = await mappedSetup(t, {
    browser: "work",
    connectedBrowsers: async () => connected,
  });

  const ok = await mappedReadCall(TOOL, { orderId: "1" }, deps);
  assert.equal(ok.isError, false);
  assert.equal(calls.length, 1);

  connected = [B]; // "work" disconnected mid-run
  const gone = await mappedReadCall(TOOL, { orderId: "1" }, deps);
  assert.equal(gone.isError, true);
  assert.match(gone.content[0].text, /BROWSER_UNAVAILABLE.*disconnected or unknown/);
  assert.equal(calls.length, 1, "operation never ran in another account's browser");
});

test("mapped reads refuse an ambiguous browser and never take the browser from tool args", async (t) => {
  const { calls, deps } = await mappedSetup(t, {
    browser: undefined,
    connectedBrowsers: async () => [A, B],
  });
  const ambiguous = await mappedReadCall(TOOL, { orderId: "1" }, deps);
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /BROWSER_UNAVAILABLE.*Several browsers/);
  assert.equal(calls.length, 0);

  // A caller-supplied browser arg is an out-of-bounds param on this surface, never a selector.
  const spoof = await mappedReadCall(TOOL, { orderId: "1", browser: "personal" }, deps);
  assert.equal(spoof.isError, true);
  assert.equal(calls.length, 0, "caller naming a browser never runs the operation");
});
