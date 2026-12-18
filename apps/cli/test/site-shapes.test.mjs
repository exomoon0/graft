import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSiteModel, parseCapture, saveModel } from "@browserkit/tools/site-to-api";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SITE = "127.0.0.1";

function itemsHar(origin) {
  const entry = {
    startedDateTime: new Date().toISOString(),
    _resourceType: "xhr",
    request: {
      method: "GET",
      url: `${origin}/api/items?q=lamp`,
      headers: [{ name: "accept", value: "application/json" }],
    },
    response: {
      status: 200,
      headers: [{ name: "content-type", value: "application/json" }],
      content: {
        mimeType: "application/json",
        text: JSON.stringify({
          items: [
            { id: 1, name: "lamp", price: 40 },
            { id: 2, name: "shade", price: 20 },
          ],
          total: 2,
        }),
      },
    },
  };
  return JSON.stringify({
    log: { version: "1.2", creator: { name: "graft-test", version: "1" }, entries: [entry] },
  });
}

function startSite() {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        items: [
          { id: 1, name: "lamp", price: 40 },
          { id: 2, name: "shade", price: 20 },
        ],
        total: 2,
      }),
    );
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({
        server,
        origin: `http://127.0.0.1:${server.address().port}`,
        requests: () => requests,
      }),
    ),
  );
}

function graft(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out: graft ${args.join(" ")}`));
    }, 20_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "graft-site-shapes-"));
  const site = await startSite();
  t.after(async () => {
    site.server.close();
    await rm(home, { recursive: true, force: true });
  });
  const env = {
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "site-to-api"),
    BROWSERKIT_HOME: join(home, "browserkit"),
  };
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = env.SITE_TO_API_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
  });
  const { model } = await buildSiteModel(parseCapture(itemsHar(site.origin), "flow"), {
    site: SITE,
  });
  await saveModel(model);
  const operation = model.operations.find((item) => item.path.startsWith("/api/items"));
  assert.ok(operation, "fixture produced the items operation");
  return { env, site, operation, fourthArg: undefined };
}

const COMPACT_FIELDS = { names: "items.*.name", total: "total", missing: "nope" };

async function createTwoShapes(env, operation) {
  const set = await graft(env, [
    "sites",
    "shape",
    "set",
    SITE,
    operation.id,
    "compact",
    "--fields",
    JSON.stringify(COMPACT_FIELDS),
    "--json",
  ]);
  assert.equal(set.code, 0, set.stderr);
  const humanSet = await graft(env, [
    "sites",
    "shape",
    "set",
    SITE,
    operation.id,
    "simple",
    "--fields",
    "names=items.*.name,total",
  ]);
  assert.equal(humanSet.code, 0, humanSet.stderr);
  assert.match(humanSet.stdout, /Saved shape simple/);
  return { set, humanSet };
}

test("graft sites shape set/get/list/delete: JSON, human, persistence and stored schema", async (t) => {
  const { env, operation } = await fixture(t);
  const { set } = await createTwoShapes(env, operation);
  assert.deepEqual(JSON.parse(set.stdout), {
    site: SITE,
    operation: operation.id,
    name: "compact",
    version: 1,
    fields: COMPACT_FIELDS,
  });
  const file = join(env.SITE_TO_API_HOME, "sites", SITE, "shapes.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  assert.equal(raw.version, 1);
  assert.deepEqual(raw.shapes[operation.id].compact.fields, COMPACT_FIELDS);
  assert.equal(JSON.stringify(raw).includes("lamp"), false, "shape files never store values");

  const listed = await graft(env, ["sites", "shape", "list", SITE, operation.id, "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout).map((entry) => entry.name),
    ["compact", "simple"],
  );
  const listedHuman = await graft(env, ["sites", "shape", "list", SITE, operation.id]);
  assert.equal(listedHuman.code, 0, listedHuman.stderr);
  assert.match(listedHuman.stdout, /compact\t/);
  assert.match(listedHuman.stdout, /simple\t/);

  const got = await graft(env, ["sites", "shape", "get", SITE, operation.id, "compact", "--json"]);
  assert.equal(got.code, 0, got.stderr);
  assert.deepEqual(JSON.parse(got.stdout).fields, COMPACT_FIELDS);
  const gotHuman = await graft(env, ["sites", "shape", "get", SITE, operation.id, "compact"]);
  assert.equal(gotHuman.code, 0, gotHuman.stderr);
  assert.match(gotHuman.stdout, /names/);
  assert.match(gotHuman.stdout, /items\.\*\.name/);

  const deleted = await graft(env, [
    "sites",
    "shape",
    "delete",
    SITE,
    operation.id,
    "simple",
    "--json",
  ]);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.deepEqual(JSON.parse(deleted.stdout), {
    site: SITE,
    operation: operation.id,
    name: "simple",
    deleted: true,
  });
  const persisted = await graft(env, [
    "sites",
    "shape",
    "get",
    SITE,
    operation.id,
    "compact",
    "--json",
  ]);
  assert.equal(persisted.code, 0, persisted.stderr);
  assert.deepEqual(JSON.parse(persisted.stdout).fields, COMPACT_FIELDS);
});

test("graft call --shape projects the answer and fails closed before a site request on unknown names", async (t) => {
  const { env, site, operation } = await fixture(t);
  await createTwoShapes(env, operation);
  const shaped = await graft(env, [
    "call",
    SITE,
    operation.id,
    "{}",
    "--transport",
    "direct",
    "--shape",
    "compact",
    "--json",
  ]);
  assert.equal(shaped.code, 0, shaped.stderr);
  assert.deepEqual(JSON.parse(shaped.stdout), {
    names: ["lamp", "shade"],
    total: 2,
    missing: null,
  });
  const rawCall = await graft(env, [
    "call",
    SITE,
    operation.id,
    "{}",
    "--transport",
    "direct",
    "--json",
  ]);
  assert.equal(rawCall.code, 0, rawCall.stderr);
  const full = JSON.parse(rawCall.stdout);
  assert.equal(full.items.length, 2);
  assert.equal("names" in full, false, "no shape returns the full answer");

  const before = site.requests();
  const unknown = await graft(env, [
    "call",
    SITE,
    operation.id,
    "{}",
    "--transport",
    "direct",
    "--shape",
    "nope",
  ]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /Unknown shape "nope"/);
  assert.match(unknown.stderr, /Available shapes: compact, simple/);
  assert.equal(site.requests(), before, "unknown shape failed closed before any site request");
});

test("shape CLI errors clearly for missing site/op/name and unknown values", async (t) => {
  const { env, operation } = await fixture(t);
  const missingName = await graft(env, ["sites", "shape", "set", SITE, operation.id]);
  assert.equal(missingName.code, 2);
  assert.match(missingName.stderr, /Usage: graft sites shape set/);
  const missingSite = await graft(env, ["sites", "shape", "list"]);
  assert.equal(missingSite.code, 2);
  assert.match(missingSite.stderr, /graft sites shape list <site> <op>/);
  const missingOp = await graft(env, [
    "sites",
    "shape",
    "set",
    SITE,
    "missingOp",
    "x",
    "--fields",
    '{"id":"id"}',
  ]);
  assert.notEqual(missingOp.code, 0);
  assert.match(missingOp.stderr, /has no operation missingOp/);
  const missingShape = await graft(env, ["sites", "shape", "get", SITE, operation.id, "nope"]);
  assert.notEqual(missingShape.code, 0);
  assert.match(missingShape.stderr, /No shapes saved/);
  await createTwoShapes(env, operation);
  const unknown = await graft(env, ["sites", "shape", "get", SITE, operation.id, "nope"]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /Available shapes: compact, simple/);
});
