import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ApiIndexClient } from "../dist/api-index-client.js";
import { ApiIndexError } from "../dist/api-index-types.js";
import { computePairDigest, sha256Hex } from "../dist/api-index-validate.js";
import { runHttpModeSetup, runIsolatedModeSetup } from "../dist/setup-modes.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/api-index", import.meta.url));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function graft(home, args, extraEnv = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], {
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "site-to-api"),
        ...extraEnv,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function startFixtureIndexServer(overrides = {}) {
  const requests = [];
  const rawManifest = JSON.parse(await readFile(join(FIXTURES_ROOT, "manifest.json"), "utf8"));
  const state = {
    manifest: structuredClone(rawManifest),
    files: new Map(),
    overrideEtag: undefined,
    corruptPaths: new Map(),
  };

  async function loadFile(relPath) {
    if (state.corruptPaths.has(relPath)) return state.corruptPaths.get(relPath);
    if (state.files.has(relPath)) return state.files.get(relPath);
    return readFile(join(FIXTURES_ROOT, relPath));
  }

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    requests.push({ method: req.method, path: urlPath, ifNoneMatch: req.headers["if-none-match"] });
    if (urlPath === "/manifest.json") {
      const etag = state.overrideEtag ?? state.manifest.etag;
      if (req.headers["if-none-match"] === etag) {
        res.statusCode = 304;
        res.setHeader("etag", etag);
        res.end();
        return;
      }
      const body = JSON.stringify(state.manifest);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("etag", etag);
      res.end(body);
      return;
    }
    const rel = urlPath.replace(/^\//, "");
    try {
      const data = await loadFile(rel);
      res.statusCode = 200;
      res.setHeader("content-type", rel.endsWith(".json") ? "application/json" : "text/markdown");
      res.end(data);
    } catch {
      res.statusCode = 404;
      res.end("not found");
    }
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(state, overrides);
  return { server, origin, state, requests, close: () => new Promise((r) => server.close(r)) };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(payload));
}

function sendLoginTrap(res) {
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end("<!doctype html><html><body><form><input type='password'></form></body></html>");
}

function handleInventory(truth, req, res, url) {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ")) return sendLoginTrap(res);
  const principal = truth["fixture-inventory"].principals[auth.slice("Bearer ".length).trim()];
  if (!principal) return sendLoginTrap(res);
  const wh = url.searchParams.get("warehouse") ?? "";
  if (!principal.warehouses.includes(wh))
    return sendJson(res, 403, { error: "forbidden", message: "Wrong warehouse." });
  return sendJson(res, 200, {
    accountId: principal.accountId,
    role: principal.role,
    warehouse: wh,
    partial: false,
    items: truth["fixture-inventory"].warehouses[wh] ?? [],
  });
}

async function startFixtureApiServer() {
  const truth = JSON.parse(await readFile(join(FIXTURES_ROOT, "fixtures/truth.json"), "utf8"));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase().trim();
      const items = truth["fixture-catalog"].products.filter((p) =>
        p.title.toLowerCase().includes(q),
      );
      return sendJson(res, 200, { query: q, partial: false, items });
    }
    if (url.pathname === "/v1/feed") {
      const topic = url.searchParams.get("topic") ?? "";
      const cursor = url.searchParams.get("cursor") ?? "start";
      const page = truth["fixture-feed"].topics[topic]?.pages[cursor];
      if (!page) return sendJson(res, 200, { topic, partial: false, nextCursor: null, items: [] });
      return sendJson(res, 200, {
        topic,
        partial: false,
        nextCursor: page.nextCursor,
        items: page.items,
      });
    }
    if (url.pathname === "/v1/inventory") return handleInventory(truth, req, res, url);
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, close: () => new Promise((r) => server.close(r)) };
}

function makeUpdatedCatalogPair(manifest, apiDoc, newVersion = "1.1.0", mutate) {
  const updatedDoc = structuredClone(apiDoc);
  updatedDoc.info.version = newVersion;
  updatedDoc.paths["/v1/search"].get["x-api-index"].identity.version = newVersion;
  if (mutate) mutate(updatedDoc);
  const apiBytes = Buffer.from(JSON.stringify(updatedDoc, null, 2));
  const skillBytes = Buffer.from(`# Fixture Catalog Search ${newVersion}\n`);
  const apiSha = sha256(apiBytes);
  const skillSha = sha256(skillBytes);
  const pairDigest = computePairDigest(apiSha, skillSha);
  const baseVersion = structuredClone(manifest.sites["fixture-catalog"].versions["1.0.0"]);
  baseVersion.version = newVersion;
  baseVersion.status = "active";
  baseVersion.apiPath = `sites/fixture-catalog/${newVersion}/api.json`;
  baseVersion.skillPath = `sites/fixture-catalog/${newVersion}/SKILL.md`;
  baseVersion.apiSha256 = apiSha;
  baseVersion.skillSha256 = skillSha;
  baseVersion.pairDigest = pairDigest;
  baseVersion.provenance.reviewStatus = "reviewed";
  return { baseVersion, apiBytes, skillBytes };
}

function refreshManifestEtag(manifest) {
  const body = { ...manifest };
  delete body.etag;
  manifest.etag = `"sha256:${sha256Hex(JSON.stringify(body))}"`;
}

test("clean client: fetch, 304 ETag reuse, A->B replay, auth, login trap, and offline stale mode", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-api-index-"));
  const indexSrv = await startFixtureIndexServer();
  const apiSrv = await startFixtureApiServer();
  t.after(async () => {
    await indexSrv.close();
    await apiSrv.close();
    await rm(home, { recursive: true, force: true });
  });

  const client = new ApiIndexClient({
    dataDir: join(home, "data"),
    source: indexSrv.origin,
  });

  const resA = await client.executeOperation(
    "fixture-catalog",
    "search_products",
    { q: "lamp" },
    { allowFixture: true, baseUrl: apiSrv.origin },
  );
  assert.equal(resA.ok, true);
  assert.equal(resA.version, "1.0.0");
  assert.equal(resA.cacheStatus, "fetched");
  assert.equal(resA.stale, false);
  assert.ok(resA.data.items.length >= 1);

  const reqCountBefore = indexSrv.requests.length;
  const resB = await client.executeOperation(
    "fixture-catalog",
    "search_products",
    { q: "mug" },
    { allowFixture: true, baseUrl: apiSrv.origin },
  );
  assert.equal(resB.ok, true);
  assert.equal(resB.cacheStatus, "revalidated_304");
  const manifestReqs = indexSrv.requests.slice(reqCountBefore);
  assert.equal(manifestReqs.length, 1);
  assert.equal(manifestReqs[0].path, "/manifest.json");
  assert.equal(manifestReqs[0].ifNoneMatch, indexSrv.state.manifest.etag);

  const offlineRes = await client.executeOperation(
    "fixture-catalog",
    "search_products",
    { q: "lamp" },
    { allowFixture: true, offline: true, baseUrl: apiSrv.origin },
  );
  assert.equal(offlineRes.cacheStatus, "offline_stale");
  assert.equal(offlineRes.stale, true);
  assert.ok(offlineRes.lastSuccessfulCheckUtc);

  await assert.rejects(
    () =>
      client.executeOperation(
        "fixture-inventory",
        "list_warehouse_inventory",
        { warehouse: "wh-alpha" },
        { allowFixture: true, baseUrl: apiSrv.origin },
      ),
    (err) => err instanceof ApiIndexError && err.code === "HTML_LOGIN_TRAP",
  );

  const truth = JSON.parse(await readFile(join(FIXTURES_ROOT, "fixtures/truth.json"), "utf8"));
  const validToken = Object.keys(truth["fixture-inventory"].principals)[0];
  const invRes = await client.executeOperation(
    "fixture-inventory",
    "list_warehouse_inventory",
    { warehouse: "wh-alpha" },
    { allowFixture: true, baseUrl: apiSrv.origin, bearerToken: validToken },
  );
  assert.equal(invRes.ok, true);
  assert.equal(invRes.data.warehouse, "wh-alpha");
});

test("month-later version switch fetches only changed site and honours explicit pin", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-api-index-vswitch-"));
  const indexSrv = await startFixtureIndexServer();
  t.after(async () => {
    await indexSrv.close();
    await rm(home, { recursive: true, force: true });
  });

  const client = new ApiIndexClient({ dataDir: join(home, "data"), source: indexSrv.origin });
  await client.resolveSite("fixture-catalog", { allowFixture: true });
  await client.resolveSite("fixture-feed", { allowFixture: true });

  const catalogApi = JSON.parse(
    await readFile(join(FIXTURES_ROOT, "sites/fixture-catalog/1.0.0/api.json"), "utf8"),
  );
  const { baseVersion, apiBytes, skillBytes } = makeUpdatedCatalogPair(
    indexSrv.state.manifest,
    catalogApi,
    "1.1.0",
  );
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.1.0"] = baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.1.0";
  indexSrv.state.manifest.sites["fixture-catalog"].latestCompatibleVersion = "1.1.0";
  indexSrv.state.files.set(baseVersion.apiPath, apiBytes);
  indexSrv.state.files.set(baseVersion.skillPath, skillBytes);
  refreshManifestEtag(indexSrv.state.manifest);

  const before = indexSrv.requests.length;
  const switched = await client.resolveSite("fixture-catalog", { allowFixture: true });
  assert.equal(switched.version, "1.1.0");
  assert.equal(switched.cacheStatus, "fetched");
  const fetchedPaths = indexSrv.requests.slice(before).map((r) => r.path);
  assert.ok(fetchedPaths.includes("/sites/fixture-catalog/1.1.0/api.json"));
  assert.ok(!fetchedPaths.some((p) => p.includes("fixture-feed")));

  await client.cache.setPin("fixture-catalog", "1.0.0");
  const pinned = await client.resolveSite("fixture-catalog", { allowFixture: true });
  assert.equal(pinned.version, "1.0.0");
  assert.equal(pinned.pinned, true);
});

test("fail-closed guards reject corrupt digest, bad schema, expanded host, permissions, writes, traversal, and untrusted source", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-api-index-sec-"));
  const indexSrv = await startFixtureIndexServer();
  t.after(async () => {
    await indexSrv.close();
    await rm(home, { recursive: true, force: true });
  });

  const client = new ApiIndexClient({ dataDir: join(home, "data"), source: indexSrv.origin });
  const initial = await client.resolveSite("fixture-catalog", { allowFixture: true });
  assert.equal(initial.version, "1.0.0");

  const catalogApi = JSON.parse(
    await readFile(join(FIXTURES_ROOT, "sites/fixture-catalog/1.0.0/api.json"), "utf8"),
  );

  const corruptPair = makeUpdatedCatalogPair(indexSrv.state.manifest, catalogApi, "1.1.0");
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.1.0"] = corruptPair.baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.1.0";
  indexSrv.state.corruptPaths.set(corruptPair.baseVersion.apiPath, Buffer.from("{}"));
  indexSrv.state.files.set(corruptPair.baseVersion.skillPath, corruptPair.skillBytes);
  refreshManifestEtag(indexSrv.state.manifest);

  await assert.rejects(
    () => client.resolveSite("fixture-catalog", { allowFixture: true }),
    (err) => err instanceof ApiIndexError && err.code === "DIGEST_MISMATCH",
  );
  const rolledBack = await client.cache.readActive("fixture-catalog");
  assert.equal(rolledBack.version, "1.0.0");

  const hostPair = makeUpdatedCatalogPair(indexSrv.state.manifest, catalogApi, "1.2.0");
  hostPair.baseVersion.origins = ["http://127.0.0.1", "https://evil.example"];
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.2.0"] = hostPair.baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.2.0";
  refreshManifestEtag(indexSrv.state.manifest);
  await assert.rejects(
    () => client.resolveSite("fixture-catalog", { allowFixture: true }),
    (err) => err instanceof ApiIndexError && err.code === "EXPANDED_HOST",
  );

  const permPair = makeUpdatedCatalogPair(indexSrv.state.manifest, catalogApi, "1.3.0");
  permPair.baseVersion.accountRequirements = ["role_scoped"];
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.3.0"] = permPair.baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.3.0";
  refreshManifestEtag(indexSrv.state.manifest);
  await assert.rejects(
    () => client.resolveSite("fixture-catalog", { allowFixture: true }),
    (err) => err instanceof ApiIndexError && err.code === "EXPANDED_PERMISSION",
  );

  const writePair = makeUpdatedCatalogPair(indexSrv.state.manifest, catalogApi, "1.4.0");
  writePair.baseVersion.effects = ["reversible_write"];
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.4.0"] = writePair.baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.4.0";
  refreshManifestEtag(indexSrv.state.manifest);
  await assert.rejects(
    () => client.resolveSite("fixture-catalog", { allowFixture: true }),
    (err) => err instanceof ApiIndexError && err.code === "WRITE_BLOCKED",
  );

  const execPair = makeUpdatedCatalogPair(indexSrv.state.manifest, catalogApi, "1.5.0", (doc) => {
    doc.paths["/v1/search"].get["x-script"] = "alert(1)";
  });
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.5.0"] = execPair.baseVersion;
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.5.0";
  indexSrv.state.files.set(execPair.baseVersion.apiPath, execPair.apiBytes);
  indexSrv.state.files.set(execPair.baseVersion.skillPath, execPair.skillBytes);
  refreshManifestEtag(indexSrv.state.manifest);
  await assert.rejects(
    () => client.resolveSite("fixture-catalog", { allowFixture: true }),
    (err) => err instanceof ApiIndexError && err.code === "EXECUTABLE_DEFINITION",
  );

  const untrusted = new ApiIndexClient({
    dataDir: join(home, "untrusted"),
    source: "https://untrusted.example/index",
  });
  await assert.rejects(
    () => untrusted.fetchManifest(false),
    (err) => err instanceof ApiIndexError && err.code === "UNTRUSTED_SOURCE",
  );

  const metadata = new ApiIndexClient({
    dataDir: join(home, "meta"),
    source: "http://169.254.169.254/latest/meta-data",
  });
  await assert.rejects(
    () => metadata.fetchManifest(false),
    (err) => err instanceof ApiIndexError && err.code === "UNSAFE_DESTINATION",
  );

  const travClient = new ApiIndexClient({ dataDir: join(home, "trav"), source: indexSrv.origin });
  indexSrv.state.manifest.sites["fixture-catalog"].versions["1.6.0"] = {
    ...execPair.baseVersion,
    version: "1.6.0",
    apiPath: "../etc/passwd",
  };
  indexSrv.state.manifest.sites["fixture-catalog"].latestVerifiedVersion = "1.6.0";
  refreshManifestEtag(indexSrv.state.manifest);
  await assert.rejects(
    () => travClient.fetchManifest(false),
    (err) => err instanceof ApiIndexError && err.code === "PATH_TRAVERSAL",
  );
});

test("CLI graft index commands and 3-mode graft setup work headless", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-api-index-cli-"));
  const indexSrv = await startFixtureIndexServer();
  const apiSrv = await startFixtureApiServer();
  t.after(async () => {
    await indexSrv.close();
    await apiSrv.close();
    await rm(home, { recursive: true, force: true });
  });

  const describe = await graft(home, ["setup", "--describe", "--json"]);
  assert.equal(describe.code, 0, describe.stderr);
  const described = JSON.parse(describe.stdout);
  assert.equal(described.silentEscalation, false);
  assert.deepEqual(
    described.modes.map((m) => m.mode),
    ["http", "isolated", "extension"],
  );

  const httpSetup = await graft(home, ["setup", "--mode", "http", "--yes", "--json"]);
  assert.equal(httpSetup.code, 0, httpSetup.stderr);
  const httpData = JSON.parse(httpSetup.stdout);
  assert.equal(httpData.mode, "http");
  assert.equal(httpData.silentEscalation, false);

  const badMode = await graft(home, ["setup", "--mode", "bogus"]);
  assert.equal(badMode.code, 2);

  const missingChrome = await runIsolatedModeSetup(join(home, "no-chrome"), async () => undefined);
  assert.equal(missingChrome.ok, false);
  assert.equal(missingChrome.silentEscalation, false);

  const directHttp = await runHttpModeSetup(join(home, "http-direct"));
  assert.equal(directHttp.ok, true);

  const listed = await graft(home, ["index", "list", "--source", indexSrv.origin, "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).sites.length, 3);

  const called = await graft(home, [
    "index",
    "call",
    "fixture-catalog",
    "search_products",
    '{"q":"lamp"}',
    "--source",
    indexSrv.origin,
    "--base-url",
    apiSrv.origin,
    "--allow-fixture",
    "--json",
  ]);
  assert.equal(called.code, 0, called.stderr);
  const callData = JSON.parse(called.stdout);
  assert.equal(callData.ok, true);
  assert.equal(callData.version, "1.0.0");

  const trap = await graft(home, [
    "index",
    "call",
    "fixture-inventory",
    "list_warehouse_inventory",
    '{"warehouse":"wh-alpha"}',
    "--source",
    indexSrv.origin,
    "--base-url",
    apiSrv.origin,
    "--allow-fixture",
    "--json",
  ]);
  assert.equal(trap.code, 3);
  assert.equal(JSON.parse(trap.stdout).error.code, "HTML_LOGIN_TRAP");

  const offline = await graft(home, [
    "index",
    "sync",
    "fixture-catalog",
    "--offline",
    "--allow-fixture",
    "--json",
  ]);
  assert.equal(offline.code, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).stale, true);
});
