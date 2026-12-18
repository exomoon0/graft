// Authorized remote profiles: config/CLI doctor routing, SDK connect and MCP routing all pin the
// exact authorized host+profile and fail closed on an unauthorized or offline profile.
import assert from "node:assert/strict";
import { execFile, ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
  authorizeRemote,
  listRemotes,
  resolveCliTarget,
  resolveHostTarget,
  resolveRemoteProfile,
} from "../dist/remotes.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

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

async function fakeDaemon(t, { token, browsers = [] } = {}) {
  const connections = [];
  const requests = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, callback) => {
      if (info.req.headers.authorization !== `Bearer ${token}`) return callback(false, 401, "No");
      connections.push(info.req.headers.authorization);
      callback(true);
    },
  });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    const invite = randomBytes(32).toString("base64url");
    socket.send(JSON.stringify({ kind: "core.invite", token: invite }));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        if (message.token !== invite) return socket.close(1008, "AUTHENTICATION_FAILED");
        socket.send(
          JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION }),
        );
        return;
      }
      requests.push(message);
      if (message.kind === "core.browsers") {
        socket.send(
          JSON.stringify({ kind: "core.browsers.result", requestId: message.requestId, browsers }),
        );
      } else if (message.kind === "core.browser.run") {
        socket.send(
          JSON.stringify({
            kind: "core.browser.result",
            requestId: message.requestId,
            value: message.browser ?? "none",
          }),
        );
      } else if (message.kind === "core.health") {
        socket.send(
          JSON.stringify({
            kind: "core.health.result",
            requestId: message.requestId,
            ok: true,
            extension: true,
            engine: true,
          }),
        );
      } else if (message.kind === "core.ping") {
        socket.send(
          JSON.stringify({ kind: "core.ping.result", requestId: message.requestId, ok: true }),
        );
      } else if (message.kind === "core.tool.call") {
        socket.send(
          JSON.stringify({
            kind: "core.tool.result",
            requestId: message.requestId,
            content: [{ type: "text", text: "{}" }],
            isError: false,
          }),
        );
      }
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${server.address().port}/core/v1`, connections, requests };
}

test("remote profiles: owner authorizes exact profiles, defaults pin, and policy fails closed", async (t) => {
  const dataDir = await tempDir(t, "graft-remote-profiles-");
  const added = await addRemote(
    {
      name: "box",
      url: "ws://100.64.0.9:4781",
      token: "secret",
      profiles: ["eval", "work"],
      profile: "eval",
    },
    dataDir,
  );
  assert.deepEqual(added.profiles, ["eval", "work"]);
  assert.equal(added.profile, "eval");
  const target = await resolveHostTarget("box", { dataDir, env: {} });
  assert.deepEqual(target.profiles, ["eval", "work"]);
  assert.equal(target.profile, "eval");
  assert.equal(resolveRemoteProfile(target, undefined), "eval");
  assert.equal(resolveRemoteProfile(target, "work"), "work");
  assert.throws(() => resolveRemoteProfile(target, "other"), /REMOTE_PROFILE_DENIED/);

  const byDefault = await resolveCliTarget({ host: "box" }, { dataDir, env: {} });
  assert.equal(byDefault.browser, "eval");
  const byBrowser = await resolveCliTarget({ host: "box", browser: "work" }, { dataDir, env: {} });
  assert.equal(byBrowser.browser, "work");
  await assert.rejects(
    () => resolveCliTarget({ host: "box", browser: "other" }, { dataDir, env: {} }),
    /REMOTE_PROFILE_DENIED/,
  );

  const cleared = await authorizeRemote(
    "box",
    { profiles: ["eval", "work"], clearProfile: true },
    dataDir,
  );
  assert.equal(cleared.profile, undefined);
  await assert.rejects(
    () => resolveCliTarget({ host: "box" }, { dataDir, env: {} }),
    /REMOTE_PROFILE_REQUIRED/,
  );
  const pinned = await authorizeRemote("box", { profile: "work" }, dataDir);
  assert.equal(pinned.profile, "work");
  assert.equal((await resolveCliTarget({ host: "box" }, { dataDir, env: {} })).browser, "work");

  const listed = await listRemotes(dataDir, {});
  assert.deepEqual(listed[0].profiles, ["eval", "work"]);
  assert.equal(listed[0].profile, "work");
  await assert.rejects(
    () =>
      addRemote(
        { name: "bad", url: "ws://100.64.0.10:4781", token: "s", profiles: ["a"], profile: "b" },
        dataDir,
      ),
    /must be one of the authorized profiles/,
  );
  await assert.rejects(
    () =>
      addRemote(
        { name: "bad", url: "ws://100.64.0.10:4781", token: "s", profiles: ["a,b"] },
        dataDir,
      ),
    /without commas/,
  );
});

test("CLI remote add/authorize and doctor enforce authorized host/profile routing", async (t) => {
  const home = await tempDir(t, "graft-remote-profile-cli-");
  const token = "profile-cli-secret-token";
  const browsers = [
    { clientInstanceId: "11111111-aaaa-4111-8111-111111111111", name: "eval", tabs: 1, sites: [] },
    { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "work", tabs: 0, sites: [] },
  ];
  const daemon = await fakeDaemon(t, { token, browsers });
  const env = { BOX_TOKEN: token };
  const added = await graft(home, [
    "remote",
    "add",
    "box",
    daemon.url,
    "--token-env",
    "BOX_TOKEN",
    "--profiles",
    "eval,work",
    "--profile",
    "eval",
  ]);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Authorized profile\(s\): eval, work \(default eval\)/);

  const listed = JSON.parse((await graft(home, ["remote", "list", "--json"])).stdout);
  assert.deepEqual(listed.remotes[0].profiles, ["eval", "work"]);
  assert.equal(listed.remotes[0].profile, "eval");

  const routed = await graft(home, ["repl", "1 + 1", "--host", "box"], env);
  assert.equal(routed.code, 0, routed.stderr);
  assert.equal(routed.stdout.trim(), "eval");
  assert.equal(
    daemon.requests.filter((message) => message.kind === "core.browser.run").at(-1).browser,
    "eval",
  );
  const work = await graft(home, ["repl", "1 + 1", "--browser", "work@box"], env);
  assert.equal(work.code, 0, work.stderr);
  assert.equal(work.stdout.trim(), "work");
  const cells = daemon.requests.filter((message) => message.kind === "core.browser.run");
  assert.equal(cells.at(-1).browserId, browsers[1].clientInstanceId);

  const before = daemon.connections.length;
  const denied = await graft(home, ["repl", "1 + 1", "--browser", "other@box"], env);
  assert.notEqual(denied.code, 0);
  assert.match(denied.stdout + denied.stderr, /REMOTE_PROFILE_DENIED/);
  assert.equal(daemon.connections.length, before, "unauthorized profile never connects");

  const doctorWork = await graft(
    home,
    ["remote", "doctor", "box", "--profile", "work", "--json"],
    env,
  );
  assert.equal(doctorWork.code, 0, doctorWork.stdout + doctorWork.stderr);
  assert.equal(JSON.parse(doctorWork.stdout).remote.profile, "work");
  assert.deepEqual(JSON.parse(doctorWork.stdout).remote.profiles, ["eval", "work"]);

  const doctorDenied = await graft(
    home,
    ["remote", "doctor", "box", "--profile", "other", "--json"],
    env,
  );
  assert.equal(doctorDenied.code, 1);
  const deniedReport = JSON.parse(doctorDenied.stdout);
  assert.equal(deniedReport.checks.find((check) => check.name === "browser").status, "fail");
  assert.match(
    deniedReport.checks.find((check) => check.name === "browser").detail,
    /not authorized/,
  );

  const authorized = await graft(home, [
    "remote",
    "authorize",
    "box",
    "--profile",
    "work",
    "--json",
  ]);
  assert.equal(authorized.code, 0, authorized.stderr);
  assert.equal(JSON.parse(authorized.stdout).profile, "work");
  assert.equal((await graft(home, ["repl", "1 + 1", "--host", "box"], env)).stdout.trim(), "work");

  const offlineHome = await tempDir(t, "graft-remote-profile-offline-");
  const offlineDaemon = await fakeDaemon(t, { token, browsers: [browsers[1]] });
  assert.equal(
    (
      await graft(offlineHome, [
        "remote",
        "add",
        "box",
        offlineDaemon.url,
        "--token-env",
        "BOX_TOKEN",
        "--profile",
        "eval",
      ])
    ).code,
    0,
  );
  const offlineDoctor = await graft(offlineHome, ["remote", "doctor", "box", "--json"], env);
  assert.equal(offlineDoctor.code, 1);
  const offlineReport = JSON.parse(offlineDoctor.stdout);
  assert.equal(offlineReport.checks.find((check) => check.name === "browser").status, "fail");
  assert.match(
    offlineReport.checks.find((check) => check.name === "browser").detail,
    /refusing to fall back/,
  );
});

test("SDK and MCP route to the authorized profile and reject an unauthorized one before connecting", async (t) => {
  const dataDir = await tempDir(t, "graft-remote-profile-sdk-");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  const token = "profile-sdk-secret-token";
  const daemon = await fakeDaemon(t, {
    token,
    browsers: [
      {
        clientInstanceId: "22222222-aaaa-4222-8222-222222222222",
        name: "eval",
        tabs: 1,
        sites: [],
      },
    ],
  });
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "SDK_PROFILE_TOKEN", profiles: ["eval"] },
    dataDir,
  );
  setEnv(t, "SDK_PROFILE_TOKEN", token);
  banSubprocesses(t);

  await assert.rejects(
    () => sdkConnect({ host: "box", browser: "other" }),
    /REMOTE_PROFILE_DENIED/,
  );
  assert.equal(daemon.connections.length, 0, "denied SDK profile never connects");
  const client = await sdkConnect({ host: "box" });
  assert.equal(await client.eval("return 1"), "eval");
  assert.equal(
    daemon.requests.filter((message) => message.kind === "core.browser.run").at(-1).browser,
    "eval",
  );
  client.close();

  await assert.rejects(
    () => startMcpServer({ surface: "code", host: "box", browser: "other" }, () => undefined),
    /REMOTE_PROFILE_DENIED/,
  );
  const sent = [];
  const server = await startMcpServer(
    { surface: "code", host: "box", browser: "eval" },
    (message) => sent.push(message),
  );
  try {
    await server.receive(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_code", arguments: { code: "return 1" } },
      },
      (message) => sent.push(message),
    );
    for (let i = 0; i < 100 && !sent.some((message) => message.id === 2); i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.equal(
      daemon.requests.filter((message) => message.kind === "core.tool.call").at(-1).browser,
      "eval",
    );
    assert.equal(sent.find((message) => message.id === 2).error, undefined);
    await server.receive(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_code", arguments: { code: "return 1", browser: "other" } },
      },
      (message) => sent.push(message),
    );
    for (let i = 0; i < 100 && !sent.some((message) => message.id === 3); i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.match(JSON.stringify(sent.find((message) => message.id === 3)), /REMOTE_PROFILE_DENIED/);
  } finally {
    await server.close();
  }
});
