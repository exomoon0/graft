// The programmatic @exomoon0/graft SDK: a direct Core WebSocket client over the running daemon,
// typed eval/call/sites, clean close semantics, and zero subprocess spawning. Pure node: all
// daemon traffic goes to an in-process WebSocket stand-in, and the mapped call hits a local
// HTTP fixture; no Chrome or real Graft daemon is involved.
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { connect, GraftClient } from "../dist/sdk.js";

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function banSubprocesses(t) {
  const original = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function spawn() {
    throw new Error("the Graft SDK must not spawn a subprocess");
  };
  t.after(() => {
    ChildProcess.prototype.spawn = original;
  });
}

async function startDaemon(t, options = {}) {
  const hellos = [];
  const requests = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        hellos.push(message);
        socket.send(JSON.stringify({ kind: "core.ready" }));
        return;
      }
      requests.push(message);
      if (message.kind === "core.browsers") {
        const browsers =
          typeof options.browsers === "function"
            ? options.browsers(message)
            : (options.browsers ?? []);
        socket.send(
          JSON.stringify({
            kind: "core.browsers.result",
            requestId: message.requestId,
            browsers,
          }),
        );
      } else if (message.kind === "core.browser.run") {
        const answer =
          typeof options.run === "function"
            ? options.run(message)
            : (options.run ?? { value: null });
        socket.send(
          JSON.stringify({
            kind: "core.browser.result",
            requestId: message.requestId,
            ...answer,
          }),
        );
      } else if (message.kind === "ping") {
        socket.send(
          JSON.stringify({ kind: "core.ping.result", requestId: message.requestId, ok: true }),
        );
      }
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}/core/v1`,
    hellos,
    requests,
  };
}

function operationOf(site, id, path, origin = `https://${site}`) {
  return {
    id,
    summary: id,
    method: "GET",
    origin,
    path,
    kind: "rest",
    params: [],
    responses: {
      200: {
        mime: "application/json",
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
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
    pageUrls: [`${origin}/`],
    samples: [],
  };
}

function modelOf(site, operations, origin = `https://${site}`) {
  return {
    version: 1,
    site,
    title: site,
    generatedAt: "2026-01-02T03:04:05.000Z",
    origins: [origin],
    security: [],
    operations,
    pages: [],
    channels: [],
    components: {},
    noise: [],
    stats: { exchanges: 1, kept: 1, captures: [] },
  };
}

async function seedModel(home, model, abilities = []) {
  const dir = join(home, "sites", model.site.replace(/:/g, "_"));
  await mkdir(join(dir, "abilities"), { recursive: true });
  await writeFile(join(dir, "model.json"), JSON.stringify(model, null, 2));
  for (const name of abilities)
    await writeFile(
      join(dir, "abilities", `${name}.json`),
      JSON.stringify({ name, site: model.site, ways: [] }),
    );
}

test("connect reads core-connection.json and supports status, browsers, eval and clean close", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-data-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  banSubprocesses(t);
  const profile = {
    clientInstanceId: "11111111-aaaa-4111-8111-111111111111",
    name: "eval",
    tabs: 2,
    sites: ["github.com"],
  };
  const daemon = await startDaemon(t, {
    browsers: [profile],
    run: (message) => ({
      value: {
        code: message.code,
        session: message.session,
        ...(message.browser ? { browser: message.browser } : {}),
        ...(message.timeoutMs ? { timeoutMs: message.timeoutMs } : {}),
      },
    }),
  });
  await writeFile(
    join(dataDir, "core-connection.json"),
    JSON.stringify({ endpoint: daemon.url, token: "file-token" }),
  );

  const client = await connect({ browser: "eval" });
  assert.ok(client instanceof GraftClient);
  assert.equal(client.isClosed, false);
  assert.equal(daemon.hellos[0].token, "file-token");
  assert.equal(daemon.hellos[0].surface, "cli");

  assert.deepEqual(await client.status(), { running: true, browsers: 1 });
  assert.deepEqual(await client.browsers(), [profile]);
  assert.deepEqual(await client.eval("return 1", { timeoutMs: 5000 }), {
    code: "return 1",
    session: "sdk",
    browser: "eval",
    timeoutMs: 5000,
  });
  assert.deepEqual(await client.eval("return 2", { browser: "other" }), {
    code: "return 2",
    session: "sdk",
    browser: "other",
  });
  const runs = daemon.requests.filter((message) => message.kind === "core.browser.run");
  assert.equal(runs.length, 2);
  assert.equal(runs[0].browser, "eval");
  assert.equal(runs[1].browser, "other");

  client.close();
  assert.equal(client.isClosed, true);
  client.close();
  await assert.rejects(() => client.status(), /closed/i);
  await assert.rejects(() => client.browsers(), /closed/i);
  await assert.rejects(() => client.sites(), /closed/i);
  await assert.rejects(() => client.eval("return 1"), /closed/i);
  await assert.rejects(() => client.call("shop.example", "listProducts", {}), /closed/i);
});

test("connect accepts explicit daemonUrl and token without a connection file", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-empty-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  const daemon = await startDaemon(t, { browsers: [] });

  const client = await connect({ daemonUrl: daemon.url, token: "explicit-token" });
  assert.equal(daemon.hellos[0].token, "explicit-token");
  assert.deepEqual(await client.status(), { running: true, browsers: 0 });
  client.close();

  await assert.rejects(() => connect(), /Graft is not running/);
  await assert.rejects(() => connect({ daemonUrl: daemon.url }), /no daemon token was given/);
  await assert.rejects(
    () => connect({ daemonUrl: "http://127.0.0.1:1", token: "t" }),
    /ws:\/\/ or wss:\/\//,
  );
});

test("eval rejects failed cells with the Graft error message and cell details", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-errors-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  const daemon = await startDaemon(t, {
    run: (message) =>
      message.code === "offline"
        ? { error: "BROWSER_OFFLINE" }
        : { error: "CELL_FAILED", detail: "boom", output: "logged line" },
  });
  const client = await connect({ daemonUrl: daemon.url, token: "t" });

  await assert.rejects(
    () => client.eval("offline"),
    (error) =>
      /Graft's browser is not connected/.test(error.message) && error.code === "BROWSER_OFFLINE",
  );
  await assert.rejects(
    () => client.eval("fail"),
    (error) =>
      /CELL_FAILED: boom/.test(error.message) &&
      error.code === "CELL_FAILED" &&
      error.detail === "boom" &&
      error.output === "logged line",
  );
  client.close();
});

test("sites lists mapped sites from the registry with graft sites filtering", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-data-");
  const siteHome = await tempDir(t, "graft-sdk-sites-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  setEnv(t, "SITE_TO_API_HOME", siteHome);
  await seedModel(
    siteHome,
    modelOf("shop.example", [
      operationOf("shop.example", "listProducts", "/api/products"),
      operationOf("shop.example", "getProduct", "/api/products/{id}"),
    ]),
    ["orderLookup"],
  );
  await seedModel(siteHome, modelOf("empty.example", []));
  await seedModel(siteHome, modelOf("127.0.0.1", [operationOf("127.0.0.1", "dev", "/api")]));
  const daemon = await startDaemon(t, { browsers: [] });
  const client = await connect({ daemonUrl: daemon.url, token: "t" });

  assert.deepEqual(await client.sites(), [
    {
      site: "shop.example",
      operations: 2,
      updated: "2026-01-02T03:04:05.000Z",
      abilities: ["orderLookup"],
    },
  ]);
  const all = await client.sites({ all: true });
  assert.deepEqual(all.map((entry) => entry.site).sort(), [
    "127.0.0.1",
    "empty.example",
    "shop.example",
  ]);
  client.close();
});

test("call invokes a mapped Site -> API operation in-process and scopes browser errors", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-data-");
  const siteHome = await tempDir(t, "graft-sdk-call-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  setEnv(t, "SITE_TO_API_HOME", siteHome);
  banSubprocesses(t);

  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("q");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, items: [{ id: 1, query }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const site = `127.0.0.1:${server.address().port}`;
  const origin = `http://${site}`;
  const operation = {
    ...operationOf(site, "listItems", "/api/items", origin),
    params: [{ name: "q", in: "query", required: true, schema: { type: "string" } }],
    responses: {
      200: {
        mime: "application/json",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" }, items: { type: "array" } },
          required: ["ok", "items"],
        },
      },
    },
  };
  await seedModel(siteHome, modelOf(site, [operation], origin));
  const daemon = await startDaemon(t, { browsers: [] });
  const client = await connect({ daemonUrl: daemon.url, token: "t" });

  assert.deepEqual(await client.call(site, "listItems", { q: "lamp" }), {
    ok: true,
    items: [{ id: 1, query: "lamp" }],
  });
  assert.equal(requests.at(-1), "/api/items?q=lamp");

  await assert.rejects(
    () => client.call(site, "missingOperation", {}),
    /has no operation missingOperation/,
  );
  const before = requests.length;
  await assert.rejects(
    () => client.call(site, "listItems", { q: "x" }, { browser: "profile-a" }),
    /No connected browser matches --browser profile-a/,
  );
  assert.equal(requests.length, before, "an unresolved browser never reaches the site");
  client.close();

  const defaulted = await connect({ daemonUrl: daemon.url, token: "t", browser: "ghost" });
  await assert.rejects(
    () => defaulted.call(site, "listItems", { q: "x" }),
    /No connected browser matches --browser ghost/,
  );
  defaulted.close();
});

test("F6/J10: call forwards the named shape option like the CLI and MCP, failing closed on unknown shapes", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-shape-data-");
  const siteHome = await tempDir(t, "graft-sdk-shape-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  setEnv(t, "SITE_TO_API_HOME", siteHome);
  banSubprocesses(t);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("q");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, items: [{ id: 1, query, name: "lamp" }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const site = `127.0.0.1:${server.address().port}`;
  const origin = `http://${site}`;
  const operation = {
    ...operationOf(site, "listItems", "/api/items", origin),
    params: [{ name: "q", in: "query", required: true, schema: { type: "string" } }],
    responses: {
      200: {
        mime: "application/json",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" }, items: { type: "array" } },
          required: ["ok", "items"],
        },
      },
    },
  };
  await seedModel(siteHome, modelOf(site, [operation], origin));
  await writeFile(
    join(siteHome, "sites", site.replace(/:/g, "_"), "shapes.json"),
    JSON.stringify({
      version: 1,
      shapes: { listItems: { compact: { version: 1, fields: { names: "items.*.name" } } } },
    }),
  );
  const daemon = await startDaemon(t, { browsers: [] });
  const client = await connect({ daemonUrl: daemon.url, token: "t" });
  const shaped = await client.call(site, "listItems", { q: "lamp" }, { shape: "compact" });
  assert.deepEqual(shaped, { names: ["lamp"] });
  assert.equal(requests.at(-1), "/api/items?q=lamp");
  const raw = await client.call(site, "listItems", { q: "lamp" });
  assert.equal(raw.items[0].name, "lamp");
  assert.equal("names" in raw, false, "no shape keeps the full answer");
  const before = requests.length;
  await assert.rejects(
    () => client.call(site, "listItems", { q: "lamp" }, { shape: "nope" }),
    /Unknown shape "nope"/,
  );
  assert.equal(requests.length, before, "an unknown shape fails closed before any site request");
  client.close();
});

test("F6/J12: a null required input from the SDK is the common missing-required-field error, not a null answer", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-null-data-");
  const siteHome = await tempDir(t, "graft-sdk-null-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  setEnv(t, "SITE_TO_API_HOME", siteHome);
  banSubprocesses(t);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, items: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const site = `127.0.0.1:${server.address().port}`;
  const origin = `http://${site}`;
  const operation = {
    ...operationOf(site, "listItems", "/api/items", origin),
    params: [
      { name: "q", in: "query", required: true, schema: { type: "string" } },
      {
        name: "note",
        in: "query",
        required: false,
        schema: { type: "string" },
        examples: ["keep"],
      },
    ],
  };
  await seedModel(siteHome, modelOf(site, [operation], origin));
  const daemon = await startDaemon(t, { browsers: [] });
  const client = await connect({ daemonUrl: daemon.url, token: "t" });
  await assert.rejects(
    () => client.call(site, "listItems", { q: null }),
    (error) =>
      error.name === "MissingParams" || /listItems needs: query:q/.test(String(error.message)),
  );
  assert.equal(requests.length, 0, "a null required field never reaches the site");
  await client.call(site, "listItems", { q: "lamp", note: null });
  assert.equal(new URL(requests[0], "http://x").searchParams.has("note"), false);
  client.close();
});
