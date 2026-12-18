// Streamable HTTP (`graft mcp --http`): bearer auth, the initialize session handshake, a real
// HTTP initialize/tools-list/tools-call round trip on loopback, the GET event stream, DELETE
// session termination, and the Host/Origin guards. The refusal tests pin the rule that a
// non-loopback shape without a token never starts.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
/* global AbortController, TextDecoder */
import { fileURLToPath } from "node:url";
import { resolveHttpMcpConfig } from "../dist/mcp-http-auth.js";
import { serveMcpHttp } from "../dist/mcp-http.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = "test-secret-for-http-mcp";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function tempHome(t, prefix = "graft-http-mcp-") {
  const home = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function startCli(t, home, extraEnv, args) {
  const child = spawn(process.execPath, [cli, "mcp", "--http", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GRAFT_DATA_DIR: join(home, "data"),
      SITE_TO_API_HOME: join(home, "sites"),
      ...extraEnv,
    },
  });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return {
    child,
    ready: async (timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = /Streamable HTTP\) at (\S+)/.exec(stdout);
        if (match) return match[1];
        if (child.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`graft mcp --http did not start: ${stderr.slice(-400)}`);
    },
    stop: async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function rpc(url, body, { token, session, headers = {} } = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(session ? { "mcp-session-id": session } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const textBody = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(textBody);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, headers: res.headers, body: parsed, text: textBody };
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-test", version: "0" },
  },
};

test("Streamable HTTP: 401 without a token, then initialize/tools-list/tools-call over real HTTP", async (t) => {
  const home = await tempHome(t);
  const port = await freePort();
  const server = startCli(t, home, { GRAFT_MCP_HTTP_TOKEN: SECRET }, ["--port", String(port)]);
  const url = await server.ready();
  assert.equal(url, `http://127.0.0.1:${port}/mcp`);

  const unauth = await rpc(url, { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate") ?? "", /Bearer/);

  const wrong = await rpc(url, initialize, { token: SECRET + "x" });
  assert.equal(wrong.status, 401);

  const missingSession = await rpc(
    url,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { token: SECRET },
  );
  assert.equal(missingSession.status, 400);

  const init = await rpc(url, initialize, { token: SECRET });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.ok(init.body.result.capabilities.tools, "initialize advertises tools");
  assert.equal(init.headers.get("mcp-protocol-version"), "2025-06-18");
  const session = init.headers.get("mcp-session-id");
  assert.ok(session && session.length >= 32, "server issues an unguessable session id");

  const noted = await rpc(
    url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      token: SECRET,
      session,
    },
  );
  assert.equal(noted.status, 202);

  const listed = await rpc(
    url,
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    {
      token: SECRET,
      session,
    },
  );
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.result.tools.map((tool) => tool.name),
    ["browser_code", "catalog_search", "send_feedback", "graft_requests"],
  );

  // A tools/call with no daemon still answers as a tool result (isError), never a transport error.
  const called = await rpc(
    url,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "browser_code", arguments: {} },
    },
    { token: SECRET, session },
  );
  assert.equal(called.status, 200);
  assert.equal(called.body.result.isError, true);
  assert.match(called.body.result.content[0].text, /needs \{code\}/);

  const unknown = await rpc(
    url,
    { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
    {
      token: SECRET,
      session: "00000000-0000-4000-8000-000000000000",
    },
  );
  assert.equal(unknown.status, 404);

  const evilOrigin = await rpc(url, initialize, {
    token: SECRET,
    headers: { origin: "https://evil.example" },
  });
  assert.equal(evilOrigin.status, 403);

  const preflight = await fetch(url, {
    method: "OPTIONS",
    headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /mcp-session-id/);
  assert.match(preflight.headers.get("access-control-expose-headers") ?? "", /mcp-session-id/);

  await server.stop();
});

test("Streamable HTTP: GET opens the event stream and DELETE ends the session", async (t) => {
  const home = await tempHome(t);
  const port = await freePort();
  const server = startCli(t, home, { GRAFT_MCP_HTTP_TOKEN: SECRET }, ["--port", String(port)]);
  const url = await server.ready();
  const init = await rpc(url, initialize, { token: SECRET });
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);

  const unknownGet = await fetch(url, {
    headers: { accept: "text/event-stream", authorization: `Bearer ${SECRET}` },
  });
  assert.equal(unknownGet.status, 400);

  const controller = new AbortController();
  const stream = await fetch(url, {
    signal: controller.signal,
    headers: {
      accept: "text/event-stream",
      authorization: `Bearer ${SECRET}`,
      "mcp-session-id": session,
    },
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = stream.body.getReader();
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("no SSE chunk")), 5000)),
  ]);
  assert.match(new TextDecoder().decode(first.value), /: open/);
  controller.abort();
  await reader.cancel().catch(() => undefined);

  const deleted = await fetch(url, {
    method: "DELETE",
    headers: { authorization: `Bearer ${SECRET}`, "mcp-session-id": session },
  });
  assert.equal(deleted.status, 204);

  const after = await rpc(
    url,
    { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
    {
      token: SECRET,
      session,
    },
  );
  assert.equal(after.status, 404);
  await server.stop();
});

test("graft mcp --http refuses a non-loopback bind without any token", async (t) => {
  const home = await tempHome(t);
  const env = { ...process.env };
  delete env.GRAFT_MCP_HTTP_TOKEN;
  const { status, stderr } = spawnSync(
    process.execPath,
    [cli, "mcp", "--http", "--host", "0.0.0.0", "--port", "0"],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "sites"),
      },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /without a token/);
});

test("auth config: loopback-anon only with no token; tunnel hosts need a token", async (t) => {
  const home = await tempHome(t);
  const anon = await resolveHttpMcpConfig({ tokensDirectory: home }, {});
  assert.equal(anon.authMode, "loopback-anon");
  assert.equal(anon.requireAuth, false);
  await assert.rejects(
    resolveHttpMcpConfig({ host: "0.0.0.0", tokensDirectory: home }, {}),
    /without a token/,
  );
  await assert.rejects(
    resolveHttpMcpConfig({ allowedHosts: ["graft.example.com"], tokensDirectory: home }, {}),
    /non-loopback Host .* without a token/,
  );
  const authed = await resolveHttpMcpConfig(
    { allowedHosts: ["graft.example.com"], tokensDirectory: home },
    { GRAFT_MCP_HTTP_TOKEN: "secret" },
  );
  assert.equal(authed.authMode, "token");
  assert.equal(authed.requireAuth, true);
});

test("direct server: sessions bind to their token and expire when idle", async (t) => {
  const tokens = { alice: "alice-token", bob: "bob-token" };
  const server = await serveMcpHttp({
    port: 0,
    host: "127.0.0.1",
    idleMs: 60,
    verify: async (token) => Object.entries(tokens).find(([, value]) => value === token)?.[0],
    receive: async (message, send) => {
      if (message.id === undefined) return;
      if (message.method === "initialize")
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stub", version: "0" },
          },
        });
      else if (message.method === "tools/list")
        send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo" }] } });
    },
  });
  t.after(() => server.close());
  assert.equal(server.url.startsWith("http://127.0.0.1:"), true);

  const init = await rpc(server.url, initialize, { token: "alice-token" });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);

  const foreign = await rpc(
    server.url,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { token: "bob-token", session },
  );
  assert.equal(foreign.status, 403);

  const own = await rpc(
    server.url,
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    { token: "alice-token", session },
  );
  assert.equal(own.status, 200);

  await new Promise((resolve) => setTimeout(resolve, 90));
  const expired = await rpc(
    server.url,
    { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
    { token: "alice-token", session },
  );
  assert.equal(expired.status, 404);
});
