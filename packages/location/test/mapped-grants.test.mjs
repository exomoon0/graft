// Restricted mapped-read operation grants: one trusted principal + one exact host + one
// exact read operation + bounded parameters, in the same mode-600 store as local-read
// grants. Deny by default; revocation immediate (re-read every check) and persistent;
// expiry honoured; writes refused at grant time and at run time. Pure node, temp dirs.
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkMappedReadGrant,
  grantLocalRead,
  grantMappedRead,
  loadMappedReadGrants,
  loadUserGrants,
  normalizeSiteHost,
  resolveTrustedPrincipal,
  revokeMappedReadGrant,
  userGrantsPath,
  validateMappedReadParams,
} from "../dist/index.js";

const BOUNDS = {
  allowedKeys: ["orderId", "limit", "tags", "verbose"],
  params: {
    orderId: { type: "string", maxLength: 16 },
    limit: { type: "number", min: 1, max: 100 },
    tags: { type: "array", maxItems: 3, itemType: "string", itemMaxLength: 8 },
    verbose: { type: "boolean" },
  },
};

function grantInput(overrides = {}) {
  return {
    user: "agent1",
    site: "shop.example.com",
    operation: "orderStatus",
    effect: "read",
    paramBounds: BOUNDS,
    ...overrides,
  };
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-mapped-grants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function check(dir, overrides = {}) {
  return checkMappedReadGrant(
    {
      trustedPrincipal: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      params: { orderId: "A-1" },
      ...overrides,
    },
    dir,
  );
}

test("happy path: in-bounds params on the exact host+operation pass, persisted across a restart", async (t) => {
  const dir = await tempDir(t);
  const grant = await grantMappedRead(grantInput(), dir);
  assert.equal(grant.kind, "mapped-read");
  assert.equal(grant.effect, "read");
  assert.equal(grant.site, "shop.example.com");
  // Restart: a fresh load from disk (no shared in-memory state) still sees and honours it.
  assert.deepEqual(
    (await loadMappedReadGrants(dir)).map((entry) => entry.id),
    [grant.id],
  );
  const ok = await check(dir, {
    params: { orderId: "A-1", limit: 5, tags: ["new", "open"], verbose: true },
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.params, { orderId: "A-1", limit: 5, tags: ["new", "open"], verbose: true });
  assert.equal(ok.grant.id, grant.id);
  if (process.platform !== "win32")
    assert.equal((await stat(userGrantsPath(dir))).mode & 0o777, 0o600);
});

test("wrong host and wrong operation are denied, naming the exact allowlist miss", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(grantInput(), dir);
  const wrongHost = await check(dir, { site: "other.example.com" });
  assert.equal(wrongHost.ok, false);
  assert.equal(wrongHost.code, "HOST_NOT_ALLOWED");
  const wrongOp = await check(dir, { operation: "listOrders" });
  assert.equal(wrongOp.ok, false);
  assert.equal(wrongOp.code, "OPERATION_NOT_ALLOWED");
  // A principal with no grant at all gets the plain PERMISSION_NEEDED refusal.
  const stranger = await check(dir, { trustedPrincipal: "mallory" });
  assert.equal(stranger.ok, false);
  assert.equal(stranger.code, "PERMISSION_NEEDED");
});

test("out-of-bounds and unknown parameters are denied; nothing is clamped into a different call", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(grantInput(), dir);
  const cases = [
    [{ orderId: "x".repeat(17) }, "PARAM_OUT_OF_BOUNDS", /orderId/],
    [{ orderId: "A-1", limit: 101 }, "PARAM_OUT_OF_BOUNDS", /limit/],
    [{ orderId: "A-1", limit: 0 }, "PARAM_OUT_OF_BOUNDS", /limit/],
    [{ orderId: "A-1", tags: ["a", "b", "c", "d"] }, "PARAM_OUT_OF_BOUNDS", /tags/],
    [{ orderId: "A-1", tags: ["toolongtag"] }, "PARAM_OUT_OF_BOUNDS", /tags\[\]/],
  ];
  for (const [params, code, pattern] of cases) {
    const result = await check(dir, { params });
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.code, code, JSON.stringify(params));
    assert.match(result.reason, pattern);
  }
  const extra = await check(dir, { params: { orderId: "A-1", admin: true } });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, "UNKNOWN_PARAM");
  assert.match(extra.reason, /"admin"/);
  const wrongType = await check(dir, { params: { orderId: "A-1", limit: "five" } });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.code, "PARAM_TYPE_MISMATCH");
  const nested = await check(dir, { params: { orderId: { id: "A-1" } } });
  assert.equal(nested.ok, false);
  assert.equal(nested.code, "PARAM_TYPE_MISMATCH");
});

test("validateMappedReadParams returns a copy, so later caller mutation cannot widen the call", () => {
  const tags = ["a"];
  const result = validateMappedReadParams(BOUNDS, { orderId: "A-1", tags });
  assert.equal(result.ok, true);
  tags.push("sneaky");
  assert.deepEqual(result.params.tags, ["a"]);
});

test("revocation is immediate on the next check and persists; expired grants are denied", async (t) => {
  const dir = await tempDir(t);
  const start = 1_700_000_000_000;
  await grantMappedRead(grantInput({ ttlSeconds: 60, now: () => start }), dir);
  assert.equal((await check(dir, { now: () => start + 59_999 })).ok, true);
  const expired = await check(dir, { now: () => start + 60_000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "GRANT_EXPIRED");

  assert.equal(
    await revokeMappedReadGrant(
      { user: "agent1", site: "shop.example.com", operation: "orderStatus" },
      dir,
    ),
    true,
  );
  const revoked = await check(dir, { now: () => start + 1_000 });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.code, "PERMISSION_NEEDED");
  assert.deepEqual(await loadMappedReadGrants(dir), []);
  assert.equal(
    await revokeMappedReadGrant(
      { user: "agent1", site: "shop.example.com", operation: "orderStatus" },
      dir,
    ),
    false,
  );
});

test("writes and irreversible effects are refused at grant time and at run time", async (t) => {
  const dir = await tempDir(t);
  for (const effect of ["write", "irreversible", "delete"])
    await assert.rejects(grantMappedRead(grantInput({ effect }), dir), /only "read"/);
  assert.deepEqual(await loadMappedReadGrants(dir), [], "no write was stored");
  await grantMappedRead(grantInput(), dir);
  const atRun = await check(dir, { effect: "write" });
  assert.equal(atRun.ok, false);
  assert.equal(atRun.code, "EFFECT_NOT_READ");
});

test("invalid hosts, operations and bounds are refused before anything is stored", async (t) => {
  const dir = await tempDir(t);
  await assert.rejects(grantMappedRead(grantInput({ site: "*.example.com" }), dir), /--site/);
  await assert.rejects(grantMappedRead(grantInput({ site: "not a host" }), dir), /--site/);
  await assert.rejects(grantMappedRead(grantInput({ operation: "bad op!" }), dir), /--op/);
  await assert.rejects(
    grantMappedRead(
      grantInput({
        paramBounds: {
          allowedKeys: ["limit"],
          params: { limit: { type: "number", min: 10, max: 1 } },
        },
      }),
      dir,
    ),
    /min is above its max/,
  );
  await assert.rejects(
    grantMappedRead(
      grantInput({ paramBounds: { allowedKeys: ["a"], params: { b: { type: "string" } } } }),
      dir,
    ),
    /not in --param-keys/,
  );
  assert.deepEqual(await loadMappedReadGrants(dir), []);
  assert.equal(normalizeSiteHost("https://Shop.Example.COM:8443/orders?x=1"), "shop.example.com");
  assert.equal(normalizeSiteHost("shop.example.com/orders"), "shop.example.com");
  assert.equal(normalizeSiteHost("*.example.com"), undefined);
});

test("mapped and local-read grants share one store without clobbering each other", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "agent1", operation: "history.search" }, dir);
  const mapped = await grantMappedRead(grantInput(), dir);
  assert.deepEqual(
    (await loadUserGrants(dir)).map((entry) => entry.operation),
    ["history.search"],
    "local view excludes mapped grants",
  );
  // Re-granting the local read must not wipe the mapped grant, and vice versa.
  await grantLocalRead({ user: "agent1", operation: "history.search", maxResults: 3 }, dir);
  assert.deepEqual(
    (await loadMappedReadGrants(dir)).map((entry) => entry.id),
    [mapped.id],
  );
  // Re-granting the same mapped triple replaces it; a different operation coexists.
  const replaced = await grantMappedRead(grantInput(), dir);
  assert.notEqual(replaced.id, mapped.id);
  await grantMappedRead(grantInput({ operation: "listOrders" }), dir);
  assert.equal((await loadMappedReadGrants(dir)).length, 2);
  assert.equal((await check(dir)).ok, true);
});

test("a tampered stored write grant fails closed", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(grantInput(), dir);
  const path = userGrantsPath(dir);
  const { readFile } = await import("node:fs/promises");
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.grants[0].effect = "write";
  await writeFile(path, JSON.stringify(stored, null, 2), "utf8");
  assert.deepEqual(await loadMappedReadGrants(dir), []);
  assert.equal((await check(dir)).ok, false);
});

test("trusted principal comes from operator env/config file, never from the caller", async (t) => {
  const dir = await tempDir(t);
  await grantMappedRead(grantInput(), dir);
  assert.equal(await resolveTrustedPrincipal(dir, {}), "local");
  assert.equal(
    await resolveTrustedPrincipal(dir, { GRAFT_GRANT_PRINCIPAL: "agent1", GRAFT_USER: "local" }),
    "agent1",
  );
  await writeFile(
    join(dir, "grant-principal.json"),
    JSON.stringify({ principal: "agent1" }),
    "utf8",
  );
  assert.equal(await resolveTrustedPrincipal(dir, {}), "agent1");
  // Explicit env still wins over the file.
  assert.equal(await resolveTrustedPrincipal(dir, { GRAFT_GRANT_PRINCIPAL: "other" }), "other");
  // Legacy env is the fallback when neither explicit env nor file names a principal.
  await rm(join(dir, "grant-principal.json"));
  assert.equal(await resolveTrustedPrincipal(dir, { GRAFT_USER: "agent1" }), "agent1");
  // A caller claiming to be agent1 while the trusted principal is someone else borrows nothing:
  // the check only ever sees the server-resolved principal.
  const spoofed = await check(dir, { trustedPrincipal: await resolveTrustedPrincipal(dir, {}) });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.code, "PERMISSION_NEEDED");
  // A malformed principal file fails closed instead of guessing.
  await writeFile(join(dir, "grant-principal.json"), "{nope", "utf8");
  await assert.rejects(resolveTrustedPrincipal(dir, {}), /refusing to guess/);
});
