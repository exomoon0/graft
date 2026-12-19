// Named remote daemons: config persistence with 0600 permissions, secret redaction, token
// resolution, --host / --browser profile@remote routing, SDK connect({ host, token }) and MCP
// remote targeting. Every remote connection goes to an in-process fake daemon requiring the
// bearer header at the upgrade and a separate one-time invite token in core.hello; no real
// daemon, Chrome or subprocess from the SDK is involved.
import assert from "node:assert/strict";
import { execFile, ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { connect as sdkConnect } from "../dist/sdk.js";
import { startMcpServer } from "../dist/mcp.js";
import {
  addRemote,
  listRemotes,
  parseBrowserTarget,
  readRemotes,
  redactSecrets,
  removeRemote,
  remotesPath,
  revokeRemote,
  resolveCliTarget,
  resolveHostTarget,
} from "../dist/remotes.js";
import { remoteRouteCheck } from "../dist/remote-doctor.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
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

function daemonReply(message, { browsers, onRun, health, revoke }) {
  const base = { requestId: message.requestId };
  switch (message.kind) {
    case "core.health":
      return {
        ...base,
        kind: "core.health.result",
        ok: true,
        daemon: true,
        extension: true,
        engine: true,
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        ms: 1,
        ...health,
      };
    case "core.browsers":
      return { ...base, kind: "core.browsers.result", browsers };
    case "core.browser.run":
      return {
        ...base,
        kind: "core.browser.result",
        value: onRun ? onRun(message) : (message.browser ?? "none"),
      };
    case "core.remote.revoke":
      return {
        ...base,
        kind: "core.remote.revoke.result",
        ...(revoke ? revoke(message) : { ok: true, revoked: true, connectionsClosed: 1 }),
      };
    case "core.tool.list":
      return { ...base, kind: "core.tool.list.result", tools: [] };
    case "ping":
    case "core.ping":
      return { ...base, kind: "core.ping.result", ok: true };
    default:
      return undefined;
  }
}

async function startRemoteDaemon(t, { token, browsers = [], onRun, health = {}, revoke } = {}) {
  const connections = [];
  const invites = [];
  const hellos = [];
  const badHellos = [];
  const requests = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, callback) => {
      const header = info.req.headers.authorization;
      if (token !== undefined && header !== `Bearer ${token}`) {
        callback(false, 401, "Unauthorized");
        return;
      }
      connections.push({ authorization: header });
      callback(true);
    },
  });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    // The device bearer opened the socket; the hello must present this separate invite instead.
    const invite = randomBytes(32).toString("base64url");
    invites.push(invite);
    socket.send(JSON.stringify({ kind: "core.invite", token: invite }));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        if (message.token !== invite) {
          badHellos.push(message);
          socket.close(1008, "AUTHENTICATION_FAILED");
          return;
        }
        hellos.push(message);
        socket.send(
          JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION }),
        );
        return;
      }
      requests.push(message);
      const reply = daemonReply(message, { browsers, onRun, health, revoke });
      if (reply) socket.send(JSON.stringify(reply));
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}/core/v1`,
    connections,
    invites,
    hellos,
    badHellos,
    requests,
  };
}

function assertInvited(daemon, token) {
  assert.equal(daemon.badHellos.length, 0, "the device bearer must never be reused as hello");
  const invite = daemon.invites.at(-1);
  assert.equal(daemon.hellos.at(-1).token, invite);
  assert.notEqual(invite, token);
}

async function graft(home, args, env = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], {
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "site-to-api"),
        BROWSERKIT_HOME: join(home, "browserkit"),
        ...env,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test("remote config persists with 0600 permissions, validates input and never lists tokens", async (t) => {
  const dataDir = await tempDir(t, "graft-remotes-");
  const added = await addRemote(
    { name: "Laptop", url: "ws://100.100.1.2:4781", tokenEnv: "LAPTOP_TOKEN" },
    dataDir,
  );
  assert.equal(added.name, "laptop");
  assert.equal(added.url, "ws://100.100.1.2:4781/core/v1");
  assert.equal(added.tokenEnv, "LAPTOP_TOKEN");
  if (process.platform !== "win32")
    assert.equal((await stat(remotesPath(dataDir))).mode & 0o777, 0o600);

  const stored = await addRemote(
    { name: "desk", url: "wss://desk.example:4781/core/v1", token: "super-secret-token" },
    dataDir,
  );
  assert.equal(stored.token, "super-secret-token");
  const listed = await listRemotes(dataDir, {});
  const text = JSON.stringify(listed);
  assert.equal(text.includes("super-secret-token"), false);
  assert.deepEqual(
    listed.map((entry) => [entry.name, entry.tokenSource]),
    [
      ["desk", "config"],
      ["laptop", "env:LAPTOP_TOKEN"],
    ],
  );

  await assert.rejects(
    () => addRemote({ name: "laptop", url: "ws://100.100.1.2:4781" }, dataDir),
    /already exists/,
  );
  await assert.rejects(
    () => addRemote({ name: "bad name", url: "ws://x:1" }, dataDir),
    /Remote name/,
  );
  await assert.rejects(
    () => addRemote({ name: "x", url: "http://x:1" }, dataDir),
    /ws:\/\/ or wss:\/\//,
  );
  await assert.rejects(
    () => addRemote({ name: "x", url: "ws://user:pass@x:1" }, dataDir),
    /must not include credentials/,
  );
  await assert.rejects(
    () => addRemote({ name: "x", url: "ws://x:1/?token=abc" }, dataDir),
    /query or fragment/,
  );
  await assert.rejects(
    () => addRemote({ name: "x", url: "ws://x:1", tokenEnv: "bad env" }, dataDir),
    /environment variable name/,
  );
  await assert.rejects(
    () => addRemote({ name: "x", url: "ws://x:1", tokenEnv: "OK", token: "abc" }, dataDir),
    /either --token-env or --token/,
  );

  assert.equal(await removeRemote("laptop", dataDir), true);
  assert.equal(await removeRemote("laptop", dataDir), false);
  assert.deepEqual(
    (await readRemotes(dataDir)).map((entry) => entry.name),
    ["desk"],
  );

  if (process.platform !== "win32") {
    await chmod(remotesPath(dataDir), 0o644);
    await assert.rejects(() => readRemotes(dataDir), /must be 600/);
    await chmod(remotesPath(dataDir), 0o600);
  }
});

test("token resolution uses env/config, reports missing env without leaking secrets", async (t) => {
  const dataDir = await tempDir(t, "graft-remotes-token-");
  await addRemote({ name: "box", url: "ws://100.64.0.9:4781", tokenEnv: "BOX_TOKEN" }, dataDir);
  await assert.rejects(() => resolveHostTarget("box", { dataDir, env: {} }), /BOX_TOKEN.*not set/);
  const resolved = await resolveHostTarget("box", {
    dataDir,
    env: { BOX_TOKEN: "env-secret-value" },
  });
  assert.equal(resolved.endpoint, "ws://100.64.0.9:4781/core/v1");
  assert.equal(resolved.token, "env-secret-value");
  assert.equal(resolved.invite, true);

  const explicit = await resolveHostTarget("box", {
    dataDir,
    env: { BOX_TOKEN: "env-secret-value" },
    token: "explicit-secret",
  });
  assert.equal(explicit.token, "explicit-secret");

  await addRemote(
    { name: "stored", url: "ws://100.64.0.10:4781", token: "stored-secret" },
    dataDir,
  );
  const stored = await resolveHostTarget("stored", { dataDir, env: {} });
  assert.equal(stored.token, "stored-secret");

  const direct = await resolveHostTarget("ws://100.64.0.11:4781", {
    dataDir,
    env: { GRAFT_REMOTE_TOKEN: "url-secret" },
  });
  assert.equal(direct.endpoint, "ws://100.64.0.11:4781/core/v1");
  assert.equal(direct.token, "url-secret");
  await assert.rejects(
    () => resolveHostTarget("ws://100.64.0.11:4781", { dataDir, env: {} }),
    /needs a token/,
  );
  await assert.rejects(() => resolveHostTarget("missing", { dataDir, env: {} }), /Unknown remote/);

  assert.equal(
    redactSecrets("failed with token stored-secret and env-secret-value", [
      "stored-secret",
      "env-secret-value",
    ]),
    "failed with token [redacted] and [redacted]",
  );
});

test("--browser profile@remote parsing and --host resolution agree on one remote", async (t) => {
  const dataDir = await tempDir(t, "graft-remotes-parse-");
  await addRemote({ name: "box", url: "ws://100.64.0.9:4781", token: "secret" }, dataDir);
  assert.deepEqual(parseBrowserTarget("eval"), { browser: "eval" });
  assert.deepEqual(parseBrowserTarget("eval@box"), { browser: "eval", remote: "box" });
  assert.deepEqual(parseBrowserTarget(undefined), {});
  assert.throws(() => parseBrowserTarget("eval@box@extra"), /only one @/);
  assert.throws(() => parseBrowserTarget("@box"), /profile name before @/);
  assert.throws(() => parseBrowserTarget("eval@"), /remote name after @/);

  const fromBrowser = await resolveCliTarget({ browser: "eval@box" }, { dataDir, env: {} });
  assert.equal(fromBrowser.browser, "eval");
  assert.equal(fromBrowser.target?.name, "box");
  assert.equal(fromBrowser.target?.token, "secret");

  const both = await resolveCliTarget({ host: "box", browser: "eval@box" }, { dataDir, env: {} });
  assert.equal(both.browser, "eval");
  assert.equal(both.target?.endpoint, "ws://100.64.0.9:4781/core/v1");
  await assert.rejects(
    () => resolveCliTarget({ host: "other", browser: "eval@box" }, { dataDir, env: {} }),
    /name different remotes/,
  );
});

test("graft remote add/list/remove/test works against a bearer-authenticated daemon", async (t) => {
  const home = await tempDir(t, "graft-remote-cli-");
  const token = "cli-remote-secret-token";
  const daemon = await startRemoteDaemon(t, { token });

  const added = await graft(home, ["remote", "add", "box", daemon.url, "--token-env", "BOX_TOKEN"]);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Added remote box/);
  assert.equal(added.stdout.includes(token), false);
  if (process.platform !== "win32")
    assert.equal((await stat(join(home, "data", "remotes.json"))).mode & 0o777, 0o600);

  const listed = await graft(home, ["remote", "list", "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  const listedJson = JSON.parse(listed.stdout);
  assert.equal(listedJson.remotes[0].name, "box");
  assert.equal(listedJson.remotes[0].tokenSource, "env:BOX_TOKEN");
  assert.equal(listed.stdout.includes(token), false);

  const passed = await graft(home, ["remote", "test", "box", "--json"], { BOX_TOKEN: token });
  assert.equal(passed.code, 0, passed.stderr + passed.stdout);
  assert.equal(JSON.parse(passed.stdout).ok, true);
  assert.equal(passed.stdout.includes(token), false);
  assertInvited(daemon, token);
  assert.equal(daemon.connections.at(-1).authorization, `Bearer ${token}`);

  const wrongSecret = "wrong-secret-value";
  const failed = await graft(home, ["remote", "test", "box"], { BOX_TOKEN: wrongSecret });
  assert.equal(failed.code, 1);
  const failureText = failed.stdout + failed.stderr;
  assert.match(failureText, /invalid or missing token/);
  assert.equal(failureText.includes(wrongSecret), false);
  assert.equal(failureText.includes(token), false);

  const stored = await graft(home, ["remote", "add", "desk", daemon.url, "--token", token]);
  assert.equal(stored.code, 0, stored.stderr);
  const config = await readFile(join(home, "data", "remotes.json"), "utf8");
  assert.match(config, /"token": "cli-remote-secret-token"/);
  const storedTest = await graft(home, ["remote", "test", "desk", "--json"]);
  assert.equal(storedTest.code, 0, storedTest.stderr);
  assert.equal(storedTest.stdout.includes(token), false);

  const removed = await graft(home, ["remote", "remove", "box"]);
  assert.equal(removed.code, 0, removed.stderr);
  const removedAgain = await graft(home, ["remote", "remove", "box"]);
  assert.equal(removedAgain.code, 1);
  assert.equal((await graft(home, ["remote", "list", "--json"])).stdout.includes("box"), false);
});

test("CLI repl, browsers and doctor route --host and --browser profile@remote to the remote daemon", async (t) => {
  const home = await tempDir(t, "graft-remote-route-");
  const token = "route-secret-token";
  const browsers = [
    {
      clientInstanceId: "11111111-aaaa-4111-8111-111111111111",
      name: "eval",
      tabs: 1,
      sites: [],
    },
  ];
  const daemon = await startRemoteDaemon(t, { token, browsers });
  const env = { BOX_TOKEN: token };
  assert.equal(
    (await graft(home, ["remote", "add", "box", daemon.url, "--token-env", "BOX_TOKEN"])).code,
    0,
  );

  const byHost = await graft(home, ["repl", "1 + 1", "--host", "box"], env);
  assert.equal(byHost.code, 0, byHost.stderr);
  assert.equal(byHost.stdout.trim(), browsers[0].clientInstanceId);
  const byHostRun = daemon.requests.filter((message) => message.kind === "core.browser.run").at(-1);
  assert.equal(byHostRun.browserId, browsers[0].clientInstanceId);
  assertInvited(daemon, token);
  assert.equal(daemon.connections.at(-1).authorization, `Bearer ${token}`);

  const byBrowser = await graft(home, ["repl", "1 + 1", "--browser", "eval@box"], env);
  assert.equal(byBrowser.code, 0, byBrowser.stderr);
  assert.equal(byBrowser.stdout.trim(), "eval");
  const run = daemon.requests.filter((message) => message.kind === "core.browser.run").at(-1);
  assert.equal(run.browser, "eval");
  assertInvited(daemon, token);

  const listed = await graft(home, ["browsers", "--host", "box", "--json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).browsers[0].name, "eval");

  const doctor = await graft(home, ["doctor", "--host", "box", "--json"], env);
  const report = JSON.parse(doctor.stdout);
  const daemonCheck = report.checks.find((check) => check.name === "daemon");
  assert.equal(daemonCheck.status, "ok");
  assert.match(daemonCheck.detail, /answered the health ping/);

  const unknown = await graft(home, ["repl", "1 + 1", "--host", "missing"], env);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stdout + unknown.stderr, /Unknown remote "missing"/);
});

test("missing or unreachable remotes fail closed and never fall back to the local daemon", async (t) => {
  const home = await tempDir(t, "graft-remote-failclosed-");
  const token = "fail-closed-secret";
  const env = { DEAD_TOKEN: token };

  // A reachable local daemon in the same data directory: a silent fallback would connect to it.
  const local = await startRemoteDaemon(t, { browsers: [] });
  await mkdir(join(home, "data"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, "data", "core-connection.json"),
    JSON.stringify({
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      endpoint: local.url,
      token: "local-token",
      pid: process.pid,
    }),
    { mode: 0o600 },
  );

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const added = await graft(home, [
    "remote",
    "add",
    "dead",
    `ws://127.0.0.1:${deadPort}`,
    "--token-env",
    "DEAD_TOKEN",
  ]);
  assert.equal(added.code, 0, added.stderr);

  for (const args of [
    ["repl", "1 + 1", "--host", "dead"],
    ["repl", "1 + 1", "--browser", "eval@dead"],
    ["status", "--host", "dead", "--json"],
    ["browsers", "--host", "dead", "--json"],
    ["doctor", "--host", "dead", "--json"],
    ["remote", "test", "dead"],
  ]) {
    const result = await graft(home, args, env);
    assert.notEqual(result.code, 0, `${args.join(" ")} must fail closed`);
    const text = result.stdout + result.stderr;
    assert.match(
      text,
      /Could not reach the Graft daemon|daemon did not answer|invalid or missing token|fail dead/i,
      `${args.join(" ")}: ${text}`,
    );
    assert.equal(text.includes(token), false, `${args.join(" ")} leaked the token`);
  }
  assert.equal(local.hellos.length, 0, "commands must never fall back to the local daemon");
  assert.equal(local.connections.length, 0, "commands must never dial the local daemon");

  setEnv(t, "GRAFT_DATA_DIR", join(home, "data"));
  setEnv(t, "DEAD_TOKEN", token);
  await assert.rejects(
    () => sdkConnect({ host: "dead" }),
    (error) => {
      assert.match(error.message, /Could not reach the Graft daemon/);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  assert.equal(local.connections.length, 0);
});

test("SDK connect({ host, token }) targets a named or direct remote without spawning or leaking", async (t) => {
  const dataDir = await tempDir(t, "graft-sdk-remote-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  const token = "sdk-remote-secret-token";
  const daemon = await startRemoteDaemon(t, {
    token,
    browsers: [
      {
        clientInstanceId: "22222222-aaaa-4222-8222-222222222222",
        name: "eval",
        tabs: 2,
        sites: ["example.com"],
      },
    ],
  });
  await addRemote({ name: "box", url: daemon.url, tokenEnv: "SDK_BOX_TOKEN" }, dataDir);
  setEnv(t, "SDK_BOX_TOKEN", token);
  banSubprocesses(t);

  const client = await sdkConnect({ host: "box", browser: "eval" });
  assert.equal(daemon.connections.at(-1).authorization, `Bearer ${token}`);
  assertInvited(daemon, token);
  assert.equal((await client.status()).running, true);
  assert.equal(await client.eval("return 1"), "eval");
  client.close();

  const direct = await sdkConnect({ host: daemon.url, token });
  assert.equal((await direct.status()).browsers, 1);
  direct.close();

  await assert.rejects(
    () => sdkConnect({ host: daemon.url, token: "wrong-secret" }),
    (error) => {
      assert.match(error.message, /invalid or missing token/);
      assert.equal(error.message.includes("wrong-secret"), false);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  await assert.rejects(
    () => sdkConnect({ host: "box", daemonUrl: daemon.url }),
    /either host or daemonUrl/,
  );
});

test("MCP server host option targets the remote daemon and keeps the token out of replies", async (t) => {
  const dataDir = await tempDir(t, "graft-mcp-remote-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  const token = "mcp-remote-secret-token";
  const daemon = await startRemoteDaemon(t, { token });
  await addRemote({ name: "box", url: daemon.url, tokenEnv: "MCP_BOX_TOKEN" }, dataDir);
  setEnv(t, "MCP_BOX_TOKEN", token);

  const sent = [];
  const server = await startMcpServer({ surface: "full", host: "box" }, (message) =>
    sent.push(message),
  );
  try {
    await server.receive({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, (message) =>
      sent.push(message),
    );
    const reply = sent.find((message) => message.id === 1);
    assert.ok(reply, "tools/list answered");
    assert.equal(reply.error, undefined);
    assert.equal(daemon.connections.at(-1).authorization, `Bearer ${token}`);
    assertInvited(daemon, token);
    assert.ok(daemon.requests.some((message) => message.kind === "core.tool.list"));
    assert.equal(JSON.stringify(sent).includes(token), false);
  } finally {
    await server.close();
  }

  await assert.rejects(
    () => startMcpServer({ surface: "code", host: "missing" }, () => undefined),
    /Unknown remote/,
  );
});

test("graft remote doctor reports all six redacted checks and profile/latency metrics", async (t) => {
  const home = await tempDir(t, "graft-remote-doctor-");
  const token = "doctor-secret-token-value";
  const browsers = [
    { clientInstanceId: "11111111-aaaa-4111-8111-111111111111", name: "eval", tabs: 1, sites: [] },
    { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "work", tabs: 0, sites: [] },
  ];
  const daemon = await startRemoteDaemon(t, { token, browsers });
  const env = { BOX_TOKEN: token };
  assert.equal(
    (await graft(home, ["remote", "add", "box", daemon.url, "--token-env", "BOX_TOKEN"])).code,
    0,
  );

  const result = await graft(home, ["remote", "doctor", "box", "--profile", "eval", "--json"], env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.includes(token), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.remote.name, "box");
  assert.equal(report.remote.tokenSource, "env:BOX_TOKEN");
  assert.deepEqual(
    report.checks.map((check) => [check.name, check.status]),
    [
      ["identity", "ok"],
      ["route", "ok"],
      ["browser", "ok"],
      ["extension", "ok"],
      ["storage", "ok"],
      ["latency", "ok"],
    ],
  );
  assert.match(report.checks.find((check) => check.name === "browser").detail, /eval/);
  assert.equal(report.latency.samplesMs.length, 5);
  assert.equal(report.latency.targetMs, 350);
  assert.ok(report.latency.p95Ms >= report.latency.p50Ms);
  assertInvited(daemon, token);

  const missing = await graft(
    home,
    ["remote", "doctor", "box", "--profile", "nope", "--json"],
    env,
  );
  assert.equal(missing.code, 1);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.checks.find((check) => check.name === "browser").status, "fail");
  assert.match(
    missingReport.checks.find((check) => check.name === "browser").detail,
    /not connected/,
  );

  const text = await graft(home, ["remote", "doctor", "box"], env);
  assert.equal(text.code, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /ok remote box/);
  assert.match(text.stdout, /latency\s+ok/);
  assert.equal(text.stdout.includes(token), false);
});

test("graft remote doctor fails closed on bad tokens, unhealthy extension, weak config and unsafe routes", async (t) => {
  const home = await tempDir(t, "graft-remote-doctor-bad-");
  const token = "doctor-bad-secret-token";
  const daemon = await startRemoteDaemon(t, { token, health: { extension: false, engine: false } });
  const env = { BOX_TOKEN: token };
  const configPath = join(home, "data", "remotes.json");
  assert.equal(
    (await graft(home, ["remote", "add", "box", daemon.url, "--token-env", "BOX_TOKEN"])).code,
    0,
  );

  const unhealthy = await graft(home, ["remote", "doctor", "box", "--json"], env);
  assert.equal(unhealthy.code, 1);
  const unhealthyReport = JSON.parse(unhealthy.stdout);
  assert.equal(unhealthyReport.checks.find((check) => check.name === "extension").status, "fail");
  assert.equal(unhealthy.stdout.includes(token), false);

  const wrongSecret = "doctor-wrong-secret";
  const badToken = await graft(home, ["remote", "doctor", "box", "--json"], {
    BOX_TOKEN: wrongSecret,
  });
  assert.equal(badToken.code, 1);
  assert.equal(badToken.stdout.includes(token), false);
  assert.equal(badToken.stdout.includes(wrongSecret), false);
  assert.equal(
    JSON.parse(badToken.stdout).checks.find((check) => check.name === "identity").status,
    "fail",
  );

  if (process.platform !== "win32") {
    await chmod(configPath, 0o644);
    const weak = await graft(home, ["remote", "doctor", "box", "--json"], env);
    assert.equal(weak.code, 1);
    const weakReport = JSON.parse(weak.stdout);
    assert.equal(weakReport.checks.find((check) => check.name === "storage").status, "fail");
    assert.match(weakReport.checks.find((check) => check.name === "storage").detail, /0644|644/);
    await chmod(configPath, 0o600);
  }

  assert.equal(remoteRouteCheck("wss://graft.example.test/core/v1").ok, true);
  assert.equal(remoteRouteCheck("ws://100.100.1.2:4781/core/v1").ok, true);
  assert.equal(remoteRouteCheck("ws://127.0.0.1:4781/core/v1").ok, true);
  assert.equal(remoteRouteCheck("ws://public.example.test:4781/core/v1").ok, false);
  assert.equal(remoteRouteCheck("ws://10.0.0.5:4781/core/v1").ok, false);
});

test("F7/J32: graft remote revoke is server-side and acknowledged before local removal; remove stays a local forget", async (t) => {
  const home = await tempDir(t, "graft-remote-revoke-");
  const token = "revoke-secret-token";
  const daemon = await startRemoteDaemon(t, { token });
  const env = { BOX_TOKEN: token };
  assert.equal(
    (await graft(home, ["remote", "add", "box", daemon.url, "--token-env", "BOX_TOKEN"])).code,
    0,
  );
  const revoked = await graft(home, ["remote", "revoke", "box", "--json"], env);
  assert.equal(revoked.code, 0, revoked.stderr + revoked.stdout);
  const outcome = JSON.parse(revoked.stdout);
  assert.equal(outcome.name, "box");
  assert.equal(outcome.acknowledged, true);
  assert.equal(outcome.localPairingRemoved, true);
  assert.equal(outcome.connectionsClosed, 1);
  assert.equal(revoked.stdout.includes(token), false);
  assert.ok(daemon.requests.some((request) => request.kind === "core.remote.revoke"));
  const listed = JSON.parse((await graft(home, ["remote", "list", "--json"])).stdout);
  assert.equal(
    listed.remotes.some((remote) => remote.name === "box"),
    false,
  );

  // An unreachable daemon records a pending revocation and keeps the local pairing.
  const closedPort = await freePort();
  assert.equal(
    (
      await graft(home, [
        "remote",
        "add",
        "offline",
        `ws://127.0.0.1:${closedPort}/core/v1`,
        "--token",
        "offline-token-value",
      ])
    ).code,
    0,
  );
  const pending = await graft(home, ["remote", "revoke", "offline", "--json"]);
  assert.equal(pending.code, 1);
  const pendingOutcome = JSON.parse(pending.stdout);
  assert.equal(pendingOutcome.acknowledged, false);
  assert.equal(pendingOutcome.localPairingRemoved, false);
  assert.match(pendingOutcome.pendingSince, /^\d{4}-/);
  const afterPending = await readRemotes(join(home, "data"));
  assert.equal(
    afterPending.find((entry) => entry.name === "offline")?.revokePendingAt?.length > 0,
    true,
  );
  const listedPending = JSON.parse((await graft(home, ["remote", "list", "--json"])).stdout);
  assert.equal(
    listedPending.remotes.find((remote) => remote.name === "offline")?.revocationPending,
    true,
  );
  const humanList = await graft(home, ["remote", "list"]);
  assert.match(humanList.stdout, /offline\t.*revocation=pending/);

  // The next revoke clears the pending state once the daemon acknowledges.
  const acknowledged = await revokeRemote("offline", {
    dataDir: join(home, "data"),
    env: {},
    request: async () => ({ ok: true, connectionsClosed: 0 }),
  });
  assert.equal(acknowledged.acknowledged, true);
  assert.equal(acknowledged.localPairingRemoved, true);
  assert.equal((await readRemotes(join(home, "data"))).length, 0);

  // Local forget never claims remote revocation.
  assert.equal(
    (await graft(home, ["remote", "add", "desk", daemon.url, "--token", token])).code,
    0,
  );
  const forgotten = await graft(home, ["remote", "remove", "desk"]);
  assert.equal(forgotten.code, 0, forgotten.stderr);
  assert.match(forgotten.stdout, /does not verify remote access revocation/);
  assert.match(forgotten.stdout, /before removing it/);
  assert.match(forgotten.stdout, /rotate\/revoke its remote token on the host/);
  assert.equal(
    daemon.requests.filter((request) => request.kind === "core.remote.revoke").length,
    1,
  );
});

test("F7/J32: a non-durable remote persistence warning keeps the pairing pending for retry", async (t) => {
  const home = await tempDir(t, "graft-remote-revoke-nondurable-");
  const token = "nondurable-revoke-token";
  const daemon = await startRemoteDaemon(t, {
    token,
    revoke: () => ({ ok: true, revoked: true, connectionsClosed: 1, error: "disk write failed" }),
  });
  assert.equal((await graft(home, ["remote", "add", "box", daemon.url, "--token", token])).code, 0);
  const pending = await graft(home, ["remote", "revoke", "box", "--json"]);
  assert.equal(pending.code, 1);
  const outcome = JSON.parse(pending.stdout);
  assert.equal(outcome.acknowledged, false);
  assert.equal(outcome.localPairingRemoved, false);
  assert.match(outcome.error, /non-durable revocation acknowledgement/);
  const remaining = await readRemotes(join(home, "data"));
  assert.equal(remaining.length, 1);
  assert.ok(remaining[0].revokePendingAt);
});

test("F7/J32: a refusal from the remote daemon keeps the pairing and records pending revocation", async (t) => {
  const home = await tempDir(t, "graft-remote-revoke-refused-");
  const token = "refused-revoke-token";
  const daemon = await startRemoteDaemon(t, {
    token,
    revoke: () => ({ ok: false, error: "the remote daemon refused the revocation" }),
  });
  assert.equal((await graft(home, ["remote", "add", "box", daemon.url, "--token", token])).code, 0);
  const refused = await graft(home, ["remote", "revoke", "box", "--json"]);
  assert.equal(refused.code, 1);
  const outcome = JSON.parse(refused.stdout);
  assert.equal(outcome.acknowledged, false);
  assert.equal(outcome.localPairingRemoved, false);
  assert.match(outcome.error, /refused the revocation/);
  assert.equal((await readRemotes(join(home, "data"))).length, 1);
});
