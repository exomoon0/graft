import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { grantMappedRead, revokeMappedReadGrant } from "@graft/location";
import { startMcpServer } from "../dist/mcp.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSiteModel, parseCapture, saveModel } from "@browserkit/tools/site-to-api";

// `graft mcp --site <domain>`: one mapped site as a focused MCP server over stdio and Streamable
// HTTP (with the shared bearer/OAuth/funnel plumbing). Only that site's operations and saved
// abilities are listed or callable, with typed schemas, the same mapped call path, symbols/gates
// (blocked sites, irreversible confirmation, task-augmented calls), and clean startup refusals.
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SITE = "127.0.0.1";
const OTHER = "other.example";
const SECRET = "site-focus-http-secret";

function har(origin) {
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
            { id: 1, name: "lamp" },
            { id: 2, name: "shade" },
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
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ items: [{ id: 1, name: "lamp" }], total: 1 }));
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({ server, origin: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function seedAbility(siteDir, name, extra) {
  const folder = join(siteDir, "abilities");
  await mkdir(folder, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(
    join(folder, `${name}.json`),
    JSON.stringify({
      name,
      site: SITE,
      kind: "read",
      inputs: { type: "object", properties: {} },
      options: {},
      stats: { runs: 0, failures: 0 },
      createdBy: "user",
      createdAt: now,
      updatedAt: now,
      ...extra,
    }),
  );
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "graft-site-focus-"));
  const site = await startSite();
  t.after(async () => {
    site.server.close();
    await rm(home, { recursive: true, force: true });
  });
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = join(home, "site-to-api");
  t.after(() => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
  });
  const { model } = await buildSiteModel(parseCapture(har(site.origin), "flow"), {
    site: SITE,
  });
  await saveModel(model);
  const operation = model.operations[0];
  assert.ok(operation, "fixture produced an operation");
  const siteDir = join(home, "site-to-api", "sites", SITE);
  await seedAbility(siteDir, "listSaved", {
    description: "Saved list of lamps",
    ways: [{ kind: "api", operation: operation.id }],
  });
  await seedAbility(siteDir, "placeOrder", {
    description: "Place the lamp order",
    kind: "action",
    effect: "irreversible",
    inputs: { type: "object", properties: { q: { type: "string" } } },
    ways: [{ kind: "api", operations: [{ operation: operation.id, params: { q: "lamp" } }] }],
  });
  await writeFile(join(siteDir, "SKILL.md"), `# ${SITE}\n`);
  await writeFile(
    join(siteDir, "shapes.json"),
    JSON.stringify({
      version: 1,
      shapes: {
        [operation.id]: {
          compact: { version: 1, fields: { names: "items.*.name", total: "total" } },
        },
      },
    }),
  );
  // Another mapped site with an operation-like tool name, an ability and a skill: none may leak.
  const otherDir = join(home, "site-to-api", "sites", OTHER);
  await mkdir(otherDir, { recursive: true });
  await writeFile(
    join(otherDir, "model.json"),
    JSON.stringify({ version: 1, site: OTHER, title: OTHER, operations: [], pages: [] }),
  );
  await writeFile(join(otherDir, "SKILL.md"), `# ${OTHER}\n`);
  await seedAbility(join(home, "site-to-api", "sites", OTHER), "otherTool", {
    site: OTHER,
    description: "Other site tool",
    ways: [],
  });
  return {
    home,
    operation,
    env: {
      GRAFT_DATA_DIR: join(home, "data"),
      SITE_TO_API_HOME: join(home, "site-to-api"),
      BROWSERKIT_HOME: join(home, "browserkit"),
      GRAFT_CATALOG_POLL_MS: "100000",
      GRAFT_EVENTS_POLL_MS: "50",
    },
  };
}

function stdioClient(env, args) {
  const child = spawn(process.execPath, [cli, "mcp", ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const waiting = new Map();
  const notes = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (message.id === undefined) notes.push(message);
      else waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const request = (method, params = {}) =>
    new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out ${method}: ${stderr}`)), 15000);
      waiting.set(++id, (message) => {
        clearTimeout(timer);
        done(message);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    notes,
    request,
    stderr: () => stderr,
    call: async (method, params) => {
      const message = await request(method, params);
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      return message.result;
    },
    close: () => child.kill(),
  };
}

async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    const found = await check();
    if (found) return found;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`never saw ${what}`);
}

test("stdio --site exposes only that site's typed tools, shapes, abilities, resources and boundaries", async (t) => {
  const { env, operation } = await fixture(t);
  const client = stdioClient(env, ["--site", SITE]);
  t.after(() => client.close());
  const init = await client.call("initialize", { protocolVersion: "2025-06-18" });
  assert.match(init.serverInfo.name, /127\.0\.0\.1/);
  const { tools } = await client.call("tools/list");
  const names = tools.map((tool) => tool.name).sort();
  const opName = operation.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  assert.deepEqual(names, ["listSaved", "placeOrder", opName].sort());
  for (const forbidden of [
    "browser_code",
    "catalog_search",
    "otherTool",
    "site__127_0_0_1__listSaved",
  ])
    assert.equal(names.includes(forbidden), false, forbidden);
  const opTool = tools.find((tool) => tool.name === opName);
  assert.equal(opTool.annotations.readOnlyHint, true);
  assert.equal(opTool.outputSchema.type, "object");
  assert.ok(opTool.inputSchema.properties.q, "typed operation input");
  assert.equal(
    opTool.inputSchema.properties.shape.type,
    "string",
    "saved shape argument is advertised",
  );
  assert.equal(tools.find((tool) => tool.name === "placeOrder").annotations.destructiveHint, true);
  assert.equal(tools.find((tool) => tool.name === "listSaved").inputSchema.type, "object");

  const resources = (await client.call("resources/list")).resources;
  assert.deepEqual(
    resources.map((resource) => resource.uri),
    [`graft://skills/${SITE}`],
  );
  const otherResource = await client.request("resources/read", { uri: `graft://skills/${OTHER}` });
  assert.equal(otherResource.error?.code, -32602);
  const mainResource = await client.call("resources/read", { uri: `graft://skills/${SITE}` });
  assert.match(mainResource.contents[0].text, new RegExp(SITE.replace(/\./g, "\\.")));

  const called = await client.call("tools/call", { name: opName, arguments: { q: "lamp" } });
  assert.equal(called.isError, false, called.content?.[0]?.text);
  assert.equal(called.executionReceipt.operation, "mapped.read");
  assert.equal(called.executionReceipt.surface, "mcp");
  assert.equal(JSON.parse(called.content[0].text).items[0].name, "lamp");
  assert.equal(called.structuredContent.items[0].name, "lamp");

  const shaped = await client.call("tools/call", {
    name: opName,
    arguments: { q: "lamp", shape: "compact" },
  });
  assert.equal(shaped.isError, false, shaped.content?.[0]?.text);
  assert.deepEqual(JSON.parse(shaped.content[0].text), { names: ["lamp"], total: 1 });
  const unknownShape = await client.call("tools/call", {
    name: opName,
    arguments: { q: "lamp", shape: "nope" },
  });
  assert.equal(unknownShape.isError, true);
  assert.match(unknownShape.content[0].text, /Unknown shape "nope".*Available shapes: compact/);
});

test("stdio --site exposes that site's saved abilities, isolation and irreversible confirmation/tasks", async (t) => {
  const { env } = await fixture(t);
  const client = stdioClient(env, ["--site", SITE]);
  t.after(() => client.close());
  await client.call("initialize", { protocolVersion: "2025-06-18" });
  const ability = await client.call("tools/call", { name: "listSaved", arguments: {} });
  assert.equal(ability.isError, false, ability.content?.[0]?.text);
  assert.equal(ability.executionReceipt.operation, "mapped.read");

  const leaked = await client.call("tools/call", { name: "otherTool", arguments: {} });
  assert.equal(leaked.isError, true);
  assert.match(leaked.content[0].text, /Unknown tool otherTool/);
  for (const name of ["browser_code", "catalog_search"]) {
    const refused = await client.call("tools/call", { name, arguments: { code: "return 1" } });
    assert.equal(refused.isError, true, name);
    assert.match(refused.content[0].text, /Unknown tool/);
  }

  const syncIrreversible = await client.request("tools/call", {
    name: "placeOrder",
    arguments: { q: "lamp" },
  });
  assert.match(
    syncIrreversible.error?.message ?? syncIrreversible.result?.content?.[0]?.text ?? "",
    /CONFIRMATION_REQUIRED: placeOrder.* was not run without confirmation/,
  );

  const created = await client.call("tools/call", {
    name: "placeOrder",
    arguments: { q: "lamp" },
    task: { ttl: 60000 },
  });
  const { taskId } = created.task;
  const asked = await until(async () => {
    const task = await client.call("tasks/get", { taskId });
    return task.status === "input_required" && task;
  }, "confirmation card");
  assert.equal(asked.inputRequest.kind, "confirm");
  assert.match(asked.inputRequest.message, /placeOrder/);
  const settled = client.call("tasks/result", { taskId });
  await client.call("tasks/input", { taskId, response: { confirm: true } });
  const done = await settled;
  assert.equal(done.isError, false, done.content?.[0]?.text);
  assert.equal(JSON.parse(done.content[0].text).result.items[0].name, "lamp");
});

test("HTTP --site serves the focused tools behind bearer auth and OAuth metadata", async (t) => {
  const { env, operation } = await fixture(t);
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [cli, "mcp", "--http", "--site", SITE, "--port", String(port)],
    {
      env: { ...process.env, ...env, GRAFT_MCP_HTTP_TOKEN: SECRET },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 20000;
  while (
    Date.now() < deadline &&
    !/Streamable HTTP\) at (\S+)/.exec(stdout) &&
    child.exitCode === null
  )
    await new Promise((done) => setTimeout(done, 50));
  const url = /Streamable HTTP\) at (\S+)/.exec(stdout)?.[1];
  assert.ok(url, `server started: ${stdout} ${stderr}`);
  const rpc = async (body, opts = {}) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.session ? { "mcp-session-id": opts.session } : {}),
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  };
  const initMessage = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  };
  assert.equal((await rpc(initMessage)).status, 401);
  assert.equal((await rpc(initMessage, { token: "wrong" })).status, 401);
  const init = await rpc(initMessage, { token: SECRET });
  assert.equal(init.status, 200, init.text);
  assert.match(init.body.result.serverInfo.name, /127\.0\.0\.1/);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  const listed = await rpc(
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { token: SECRET, session },
  );
  const names = listed.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes(operation.id), names.join(", "));
  assert.equal(names.includes("browser_code"), false);
  assert.equal(names.includes("catalog_search"), false);
  const called = await rpc(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: operation.id, arguments: { q: "lamp", shape: "compact" } },
    },
    { token: SECRET, session },
  );
  assert.equal(called.status, 200, called.text);
  assert.equal(called.body.result.isError, false, called.body.result.content?.[0]?.text);
  assert.deepEqual(JSON.parse(called.body.result.content[0].text), { names: ["lamp"], total: 1 });
  const oauth = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`);
  assert.equal(oauth.status, 200);
  const evil = await rpc(initMessage, {
    token: SECRET,
    headers: { origin: "https://evil.example" },
  });
  assert.equal(evil.status, 403);
});

test("--site fails cleanly for unmapped or empty sites and accepts --funnel/--tunnel option parsing", async (t) => {
  const { env, home } = await fixture(t);
  const unmapped = spawnSync(process.execPath, [cli, "mcp", "--site", "unmapped.example"], {
    encoding: "utf8",
    input: "",
    timeout: 20000,
    env: { ...process.env, ...env },
  });
  assert.notEqual(unmapped.status, 0);
  assert.match(unmapped.stderr, /unmapped\.example is not mapped yet/);

  const emptyDir = join(home, "site-to-api", "sites", "empty.example");
  await mkdir(emptyDir, { recursive: true });
  await writeFile(
    join(emptyDir, "model.json"),
    JSON.stringify({
      version: 1,
      site: "empty.example",
      title: "empty",
      operations: [],
      pages: [],
    }),
  );
  const empty = spawnSync(process.execPath, [cli, "mcp", "--site", "empty.example"], {
    encoding: "utf8",
    input: "",
    timeout: 20000,
    env: { ...process.env, ...env },
  });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /empty\.example has no operations or abilities to serve/);

  // Flag validation still rejects bad combinations rather than treating --site as one.
  const badFlags = spawnSync(
    process.execPath,
    [cli, "mcp", "--http", "--site", SITE, "--tunnel", "--funnel", "--port", "0"],
    { encoding: "utf8", timeout: 20000, env: { ...process.env, ...env } },
  );
  assert.notEqual(badFlags.status, 0);
  assert.match(badFlags.stderr, /cannot be used together/);
  const tunnelNoHttp = spawnSync(process.execPath, [cli, "mcp", "--site", SITE, "--tunnel"], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, ...env },
  });
  assert.notEqual(tunnelNoHttp.status, 0);
  assert.match(tunnelNoHttp.stderr, /require --http/);
});

test("--site works with --funnel option parsing (mocked tailscale) and exposes only that site", async (t) => {
  const { env, home } = await fixture(t);
  if (process.platform === "win32") return;
  const binDir = join(home, "bin");
  await mkdir(binDir, { recursive: true });
  const tailscale = join(binDir, "tailscale");
  await writeFile(
    tailscale,
    `#!${process.execPath}
if (process.argv[2] === "status") process.stdout.write(JSON.stringify({ BackendState: "Running", Self: { DNSName: "node.tailnet.ts.net." } }));
else if (process.argv[2] === "funnel" && process.argv[3] === "--bg") process.stdout.write("Available on the internet:\\nhttps://node.tailnet.ts.net/\\n");
else process.stdout.write("reset\\n");
`,
    { mode: 0o755 },
  );
  const child = spawn(
    process.execPath,
    [cli, "mcp", "--http", "--site", SITE, "--funnel", "--port", "0"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
    },
  );
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 20000;
  while (
    Date.now() < deadline &&
    !/Public MCP URL: https:\/\/node\.tailnet\.ts\.net\/mcp/.test(stdout) &&
    child.exitCode === null
  )
    await new Promise((done) => setTimeout(done, 50));
  assert.match(
    stdout,
    /Public MCP URL: https:\/\/node\.tailnet\.ts\.net\/mcp/,
    `${stdout} ${stderr}`,
  );
  assert.match(stdout, /Authorization: Bearer graft_mcp_/);
  const localUrl = /MCP \(Streamable HTTP\) at (http:\/\/127\.0\.0\.1:(\d+)\/mcp)/.exec(stdout);
  assert.ok(localUrl, stdout);
  const token = /Authorization: Bearer (graft_mcp_\S+)/.exec(stdout)?.[1];
  const res = await fetch(localUrl[1], {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "f", version: "0" },
      },
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.result.serverInfo.name, /127\.0\.0\.1/);
});

async function fixtureEndpoint(t, label) {
  const requests = [];
  const browser = randomUUID();
  let currentBrowser = browser;
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((done) => ws.once("listening", done));
  ws.on("connection", (socket) => {
    socket.send(JSON.stringify({ kind: "core.invite", token: "fixture-handshake-token" }));
    socket.on("message", (raw) => {
      const m = JSON.parse(raw);
      const answer =
        m.kind === "core.hello"
          ? { kind: "core.ready" }
          : m.kind === "core.browsers"
            ? {
                kind: "core.browsers.result",
                browsers: [{ name: "work", clientInstanceId: currentBrowser }],
              }
            : m.kind === "core.browser.run"
              ? {
                  kind: "core.browser.result",
                  value: { items: [{ id: 1, name: label }], total: 1 },
                }
              : undefined;
      if (m.kind === "core.browser.run") requests.push(m);
      if (answer) socket.send(JSON.stringify({ requestId: m.requestId, ...answer }));
    });
  });
  t.after(() => {
    for (const s of ws.clients) s.terminate();
    ws.close();
  });
  return {
    host: `ws://127.0.0.1:${ws.address().port}`,
    browser,
    requests,
    replace: () => {
      currentBrowser = randomUUID();
    },
  };
}

function directMcpRequest(server, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for scoped call")), 10000);
    server
      .receive({ jsonrpc: "2.0", id: 1, method, params }, (answer) => {
        clearTimeout(timer);
        if (answer.error) reject(new Error(JSON.stringify(answer.error)));
        else resolve(answer.result);
      })
      .catch(reject);
  });
}

function directMcpCall(server, name, args) {
  return directMcpRequest(server, "tools/call", { name, arguments: args });
}

test("two pinned site servers never cross endpoints and honor immediate grant revocation", async (t) => {
  const { env, operation } = await fixture(t);
  const oldPrincipal = process.env.GRAFT_GRANT_PRINCIPAL;
  process.env.GRAFT_GRANT_PRINCIPAL = "fixture-agent";
  t.after(() => {
    if (oldPrincipal === undefined) delete process.env.GRAFT_GRANT_PRINCIPAL;
    else process.env.GRAFT_GRANT_PRINCIPAL = oldPrincipal;
  });
  const one = await fixtureEndpoint(t, "first");
  const two = await fixtureEndpoint(t, "second");
  const options = {
    site: SITE,
    token: "fixture-remote-token",
    browser: "work",
    dataDir: env.GRAFT_DATA_DIR,
  };
  const first = await startMcpServer({ ...options, host: one.host }, () => {});
  const second = await startMcpServer({ ...options, host: two.host }, () => {});
  t.after(async () => {
    await first.close();
    await second.close();
  });
  const name = operation.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 55);
  const scope = { user: "fixture-agent", site: SITE, operation: operation.id };
  assert.equal((await directMcpCall(first, name, { q: "lamp" })).isError, true);
  assert.equal(one.requests.length, 0);
  assert.equal(two.requests.length, 0);
  await grantMappedRead(
    { ...scope, effect: "read", paramBounds: { allowedKeys: ["q"] } },
    env.GRAFT_DATA_DIR,
  );
  const [a, b] = await Promise.all([
    directMcpCall(first, name, { q: "lamp" }),
    directMcpCall(second, name, { q: "lamp" }),
  ]);
  assert.equal(a.isError, false, a.content[0].text);
  assert.equal(b.isError, false, b.content[0].text);
  assert.match(a.content[0].text, /first/);
  assert.match(b.content[0].text, /second/);
  assert.equal(one.requests[0].browser, "work");
  assert.equal(two.requests[0].browser, "work");
  assert.equal(one.requests[0].browserId, one.browser);
  assert.equal(two.requests[0].browserId, two.browser);
  const { task } = await directMcpRequest(second, "tasks/create", {
    name,
    arguments: { q: "lamp" },
  });
  const taskReply = await directMcpRequest(second, "tasks/result", { taskId: task.taskId });
  assert.equal(taskReply.isError, false, taskReply.content[0].text);
  assert.equal(two.requests[1].browserId, two.browser);
  two.replace();
  const refused = await directMcpCall(second, name, { q: "lamp" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /disconnected or changed/);
  await revokeMappedReadGrant(scope, env.GRAFT_DATA_DIR);
  assert.equal((await directMcpCall(first, name, { q: "lamp" })).isError, true);
  assert.equal(one.requests.length, 1);
  assert.equal(two.requests.length, 2);
});

test("F3/J14: one authorization predicate governs listed, direct and queued calls across local and pinned servers", async (t) => {
  const { env, operation } = await fixture(t);
  const oldPrincipal = process.env.GRAFT_GRANT_PRINCIPAL;
  process.env.GRAFT_GRANT_PRINCIPAL = "fixture-agent";
  t.after(() => {
    if (oldPrincipal === undefined) delete process.env.GRAFT_GRANT_PRINCIPAL;
    else process.env.GRAFT_GRANT_PRINCIPAL = oldPrincipal;
  });
  const endpoint = await fixtureEndpoint(t, "pinned");
  const pinned = await startMcpServer(
    {
      site: SITE,
      token: "fixture-remote-token",
      browser: "work",
      dataDir: env.GRAFT_DATA_DIR,
      host: endpoint.host,
    },
    () => {},
  );
  t.after(() => pinned.close());
  const name = operation.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 55);
  const scope = { user: "fixture-agent", site: SITE, operation: operation.id };

  const listed = async (server) => {
    const result = await directMcpRequest(server, "tools/list", {});
    return result.tools.map((tool) => tool.name);
  };
  const queued = async (server, args) => {
    const { task } = await directMcpRequest(server, "tasks/create", { name, arguments: args });
    try {
      return await directMcpRequest(server, "tasks/result", { taskId: task.taskId });
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  };

  // No grant: unlisted, direct denied, queued denied, nothing reaches the remote endpoint.
  assert.equal((await listed(pinned)).includes(name), false, "ungranted operation is not listed");
  const noGrantDirect = await directMcpCall(pinned, name, { q: "lamp" });
  assert.equal(noGrantDirect.isError, true);
  assert.match(noGrantDirect.content[0].text, /PERMISSION_NEEDED/);
  const noGrantQueued = await queued(pinned, { q: "lamp" });
  assert.equal(noGrantQueued.isError, true);
  assert.match(noGrantQueued.content[0].text, /PERMISSION_NEEDED/);
  assert.equal(endpoint.requests.length, 0);

  // Grant: listed, direct and queued all dispatch identically.
  await grantMappedRead(
    { ...scope, effect: "read", paramBounds: { allowedKeys: ["q"] } },
    env.GRAFT_DATA_DIR,
  );
  assert.equal((await listed(pinned)).includes(name), true, "granted operation is listed");
  const grantedDirect = await directMcpCall(pinned, name, { q: "lamp" });
  assert.equal(grantedDirect.isError, false, grantedDirect.content[0].text);
  const grantedQueued = await queued(pinned, { q: "lamp" });
  assert.equal(grantedQueued.isError, false, grantedQueued.content[0].text);
  assert.equal(endpoint.requests.length, 2);

  // Revoke: listed, direct and queued are denied again with the same predicate answer.
  await revokeMappedReadGrant(scope, env.GRAFT_DATA_DIR);
  assert.equal((await listed(pinned)).includes(name), false, "revoked operation is unlisted");
  const revokedDirect = await directMcpCall(pinned, name, { q: "lamp" });
  assert.equal(revokedDirect.isError, true);
  assert.match(revokedDirect.content[0].text, /PERMISSION_NEEDED/);
  const revokedQueued = await queued(pinned, { q: "lamp" });
  assert.equal(revokedQueued.isError, true);
  assert.match(revokedQueued.content[0].text, /PERMISSION_NEEDED/);
  assert.equal(endpoint.requests.length, 2, "revoked calls never reach the remote endpoint");

  // Restricted local stdio (--surface mapped --site) enforces the exact same no-grant -> grant -> revoke lifecycle.
  const restrictedLocal = stdioClient(env, ["--surface", "mapped", "--site", SITE]);
  t.after(() => restrictedLocal.close());
  await restrictedLocal.call("initialize", { protocolVersion: "2025-06-18" });
  const restrictedNoGrantList = (await restrictedLocal.call("tools/list", {})).tools.map(
    (t) => t.name,
  );
  assert.equal(
    restrictedNoGrantList.includes(name),
    false,
    "restricted local stdio hides ungranted ops",
  );
  const restrictedNoGrantCall = await restrictedLocal.call("tools/call", {
    name,
    arguments: { q: "lamp" },
  });
  assert.equal(restrictedNoGrantCall.isError, true);
  assert.match(restrictedNoGrantCall.content[0].text, /PERMISSION_NEEDED/);

  await grantMappedRead(
    { ...scope, effect: "read", paramBounds: { allowedKeys: ["q"] } },
    env.GRAFT_DATA_DIR,
  );
  const restrictedGrantedList = (await restrictedLocal.call("tools/list", {})).tools.map(
    (t) => t.name,
  );
  assert.equal(
    restrictedGrantedList.includes(name),
    true,
    "restricted local stdio lists granted op",
  );
  await revokeMappedReadGrant(scope, env.GRAFT_DATA_DIR);
  const restrictedRevokedList = (await restrictedLocal.call("tools/list", {})).tools.map(
    (t) => t.name,
  );
  assert.equal(
    restrictedRevokedList.includes(name),
    false,
    "restricted local stdio hides revoked op",
  );
  const restrictedRevokedCall = await restrictedLocal.call("tools/call", {
    name,
    arguments: { q: "lamp" },
  });
  assert.equal(restrictedRevokedCall.isError, true);
  assert.match(restrictedRevokedCall.content[0].text, /PERMISSION_NEEDED/);

  // Ordinary local owner stdio server (--site without --surface mapped) stays explicitly separate.
  const local = stdioClient(env, ["--site", SITE]);
  t.after(() => local.close());
  await local.call("initialize", { protocolVersion: "2025-06-18" });
  const localListed = (await local.call("tools/list", {})).tools.map((tool) => tool.name);
  assert.ok(localListed.includes(name), "local owner server lists the site's operation");
  const localCalled = await local.call("tools/call", { name, arguments: { q: "lamp" } });
  assert.equal(localCalled.isError, false, localCalled.content?.[0]?.text);
});
