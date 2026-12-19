// Truthful destination readiness and controlled loopback carryover: explicit site/account scope,
// authorized host/profile routing, fail-closed profile handling, delegated-auth independence,
// and cookie-bound web sessions that need one manual /remote-view sign-in plus a durable
// continuation with zero duplicate writes. Zero live credentials, real network or Chrome.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { startMcpServer } from "../dist/mcp.js";
import { addRemote } from "../dist/remotes.js";
import {
  assessRemoteReadiness,
  carryoverPolicyPath,
  evaluateRemoteReadiness,
  normalizeCarryoverAccount,
  normalizeCarryoverSite,
  readCarryoverPolicies,
} from "../dist/remote-readiness.js";
import {
  appendRemoteTaskEvent,
  assertRemoteReplayAllowed,
  readRemoteTaskJournal,
  remoteTaskState,
} from "../dist/remote-task-journal.js";
import {
  getJson,
  postJson,
  startLoopbackCarryoverService,
} from "./fixtures/loopback-carryover-service.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = "readiness-remote-token-secret";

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

async function fakeDaemon(t, { token = SECRET, browsers = [], health = {}, observed } = {}) {
  const connections = [];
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
      if (message.kind === "core.browsers")
        return socket.send(
          JSON.stringify({ kind: "core.browsers.result", requestId: message.requestId, browsers }),
        );
      if (message.kind === "core.site-account")
        return socket.send(
          JSON.stringify({
            kind: "core.site-account.result",
            requestId: message.requestId,
            ok: true,
            site: message.site,
            ...(message.account ? { account: message.account } : {}),
            observed:
              observed === undefined
                ? {
                    site: message.site,
                    signedIn: true,
                    document: {
                      tabId: 1,
                      navigationEpoch: "fixture",
                      url: `https://${message.site}/inbox`,
                    },
                    ...(message.account ? { account: message.account } : {}),
                    evidence: ["test observation"],
                    observedAt: "2026-12-18T00:00:00.000Z",
                  }
                : observed,
          }),
        );
      if (message.kind === "core.health")
        return socket.send(
          JSON.stringify({
            kind: "core.health.result",
            requestId: message.requestId,
            ok: true,
            daemon: true,
            extension: true,
            engine: true,
            protocolVersion: SUPPORTED_PROTOCOL_VERSION,
            ms: 1,
            ...health,
          }),
        );
      if (message.kind === "core.ping" || message.kind === "ping")
        return socket.send(
          JSON.stringify({ kind: "core.ping.result", requestId: message.requestId, ok: true }),
        );
    });
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  return { url: `ws://127.0.0.1:${server.address().port}/core/v1`, connections, close };
}

async function writePolicy(dataDir, scopes) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = carryoverPolicyPath(dataDir);
  const bound = scopes.map((entry) => ({ host: "box", profile: "eval", ...entry }));
  await writeFile(path, JSON.stringify({ version: 1, scopes: bound }, null, 2) + "\n", {
    mode: 0o600,
  });
  if (process.platform !== "win32") await chmod(path, 0o600);
  return path;
}

function postRaw(origin, path, body, headers = {}) {
  const url = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }),
        );
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("readiness statuses, scope normalization and handoff guidance are explicit and fail closed", async () => {
  assert.equal(normalizeCarryoverSite("https://App.Example.Test/inbox"), "app.example.test");
  assert.equal(normalizeCarryoverSite("127.0.0.1:4321"), "127.0.0.1:4321");
  assert.equal(normalizeCarryoverAccount("  owner@example.test  "), "owner@example.test");
  assert.throws(() => normalizeCarryoverSite("https://user:pass@app.example.test"), /credentials/);
  assert.throws(() => normalizeCarryoverAccount("   "), /explicit --account/);

  const scope = { site: "app.example.test", account: "owner@example.test" };
  const online = {
    remote: "box",
    hostReachable: true,
    profile: "work",
    profileConnected: true,
    healthOk: true,
    observedAccount: {
      signedIn: true,
      account: "owner@example.test",
      document: { tabId: 1, navigationEpoch: "fixture", url: "https://app.example.test/inbox" },
      evidence: ["account text observed"],
      observedAt: "2026-12-18T00:00:00.000Z",
    },
  };
  const statusOf = (mode, destination = online) =>
    evaluateRemoteReadiness({
      scope,
      destination,
      ...(mode ? { policy: { ...scope, mode, host: "box", profile: "work" } } : {}),
    });

  assert.equal(statusOf("delegated-auth").status, "READY_DELEGATED_AUTH");
  const signin = statusOf("web-session");
  assert.equal(signin.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(signin.ok, false);
  assert.equal(signin.handoff.route, "exact-tab");
  assert.equal(signin.handoff.requestPath, "/remote-view/requests/<id>");
  assert.deepEqual(signin.handoff.expected, scope);
  assert.match(signin.nextStep, /durable continuation/);
  assert.equal(signin.framing, "groundwork-fallback");
  assert.match(signin.unresolvedGap, /remains unresolved/);
  assert.equal(signin.handoff.request, "HumanRequest");
  assert.equal(statusOf(undefined).status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(statusOf(undefined).policySource, "default");
  assert.equal(statusOf("unsupported").status, "UNSUPPORTED_CARRYOVER");
  assert.equal(
    statusOf("delegated-auth", { ...online, hostReachable: false, detail: "refused" }).status,
    "BLOCKED_OFFLINE_HOST",
  );
  assert.equal(
    statusOf("remote-profile", { ...online, profileConnected: false }).status,
    "BLOCKED_OFFLINE_HOST",
  );
  assert.match(
    statusOf("remote-profile", { ...online, profileConnected: false }).reason,
    /refusing to fall back/,
  );
});

const EVAL_BROWSERS = [
  { clientInstanceId: "11111111-aaaa-4111-8111-111111111111", name: "eval", tabs: 1, sites: [] },
  { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "work", tabs: 0, sites: [] },
];
const SCOPE = { site: "app.example.test", account: "owner@example.test" };

async function setupCliReadiness(t, prefix) {
  const home = await tempDir(t, prefix);
  const dataDir = join(home, "data");
  const daemon = await fakeDaemon(t, { browsers: EVAL_BROWSERS });
  const env = { BOX_TOKEN: SECRET };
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
  assert.equal(added.code, 0, added.stdout + added.stderr);
  return { home, dataDir, daemon, env, scope: SCOPE };
}

function readinessCli(home, env, extra = []) {
  return graft(
    home,
    [
      "remote",
      "readiness",
      "box",
      "--site",
      SCOPE.site,
      "--account",
      SCOPE.account,
      "--json",
      ...extra,
    ],
    env,
  );
}

test("CLI remote readiness reports truthful statuses, framing and redaction", async (t) => {
  const { home, dataDir, env } = await setupCliReadiness(t, "graft-readiness-cli-");
  await writePolicy(dataDir, [{ ...SCOPE, mode: "delegated-auth" }]);
  const delegated = await readinessCli(home, env);
  assert.equal(delegated.code, 0, delegated.stdout + delegated.stderr);
  assert.equal(delegated.stdout.includes(SECRET), false);
  assert.equal(JSON.parse(delegated.stdout).status, "READY_DELEGATED_AUTH");
  await writePolicy(dataDir, [{ ...SCOPE, mode: "remote-profile" }]);
  const profile = await readinessCli(home, env);
  assert.equal(profile.code, 0, profile.stdout + profile.stderr);
  assert.equal(JSON.parse(profile.stdout).status, "READY_REMOTE_PROFILE");

  await writePolicy(dataDir, [{ ...SCOPE, mode: "web-session" }]);
  const signin = await readinessCli(home, env);
  assert.equal(signin.code, 1);
  const signinBody = JSON.parse(signin.stdout);
  assert.equal(signinBody.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(signinBody.handoff.requestPath, "/remote-view/requests/<id>");
  assert.match(signinBody.handoff.call, /browser\.handoff/);
  assert.match(signinBody.handoff.call, /"app\.example\.test"/);
  assert.match(signinBody.nextStep, /browser\.handoff\(\{kind: "auth"/);
  assert.equal(signinBody.framing, "groundwork-fallback");
  assert.match(signinBody.unresolvedGap, /remains unresolved/);
  assert.equal(signin.stdout.includes(SECRET), false);
  const doctor = await graft(
    home,
    ["remote", "doctor", "box", "--site", SCOPE.site, "--account", SCOPE.account, "--json"],
    env,
  );
  assert.equal(doctor.code, 1);
  assert.equal(doctor.stdout.includes(SECRET), false);
  const doctorBody = JSON.parse(doctor.stdout);
  assert.equal(doctorBody.readiness.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(doctorBody.checks.find((check) => check.name === "readiness").status, "fail");
  assert.match(doctorBody.checks.find((check) => check.name === "readiness").fix, /remote-view/);
  assert.match(doctorBody.readiness.nextStep, /browser\.handoff\(\{kind: "auth"/);
  await writePolicy(dataDir, [{ ...SCOPE, mode: "unsupported" }]);
  const unsupported = await readinessCli(home, env);
  assert.equal(unsupported.code, 1);
  assert.equal(JSON.parse(unsupported.stdout).status, "UNSUPPORTED_CARRYOVER");

  await rm(carryoverPolicyPath(dataDir));
  const fallback = await readinessCli(home, env);
  assert.equal(JSON.parse(fallback.stdout).status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(JSON.parse(fallback.stdout).policySource, "default");
});

test("CLI readiness fails closed on denied profiles, missing scope and offline hosts", async (t) => {
  const { home, env } = await setupCliReadiness(t, "graft-readiness-refusals-");
  const denied = await readinessCli(home, env, ["--profile", "other"]);
  assert.notEqual(denied.code, 0);
  assert.match(denied.stdout + denied.stderr, /REMOTE_PROFILE_DENIED/);

  const missing = await graft(home, ["remote", "readiness", "box", "--site", SCOPE.site], env);
  assert.notEqual(missing.code, 0);

  const offlineHome = await tempDir(t, "graft-readiness-offline-");
  const offlineDaemon = await fakeDaemon(t, { browsers: EVAL_BROWSERS });
  await addRemote(
    { name: "box", url: offlineDaemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"] },
    join(offlineHome, "data"),
  );
  await offlineDaemon.close();
  const offline = await graft(
    offlineHome,
    ["remote", "readiness", "box", "--site", SCOPE.site, "--account", SCOPE.account, "--json"],
    env,
  );
  assert.equal(offline.code, 1);
  assert.equal(JSON.parse(offline.stdout).status, "BLOCKED_OFFLINE_HOST");

  const profileHome = await tempDir(t, "graft-readiness-profile-");
  const profileDaemon = await fakeDaemon(t, { browsers: [EVAL_BROWSERS[1]] });
  await addRemote(
    { name: "box", url: profileDaemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"] },
    join(profileHome, "data"),
  );
  const offlineProfile = await graft(
    profileHome,
    ["remote", "readiness", "box", "--site", SCOPE.site, "--account", SCOPE.account, "--json"],
    env,
  );
  assert.equal(offlineProfile.code, 1);
  const offlineBody = JSON.parse(offlineProfile.stdout);
  assert.equal(offlineBody.status, "BLOCKED_OFFLINE_HOST");
  assert.match(offlineBody.reason, /refusing to fall back/);
});

test("MCP graft_remote_readiness checks an explicit scope and reports the same status", async (t) => {
  const home = await tempDir(t, "graft-readiness-mcp-");
  const dataDir = join(home, "data");
  setEnv(t, "GRAFT_DATA_DIR", dataDir);
  setEnv(t, "BOX_TOKEN", SECRET);
  const daemon = await fakeDaemon(t, {
    browsers: [
      {
        clientInstanceId: "11111111-aaaa-4111-8111-111111111111",
        name: "eval",
        tabs: 1,
        sites: [],
      },
    ],
  });
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"] },
    dataDir,
  );
  await writePolicy(dataDir, [
    { site: "app.example.test", account: "owner@example.test", mode: "delegated-auth" },
  ]);
  const sent = [];
  const server = await startMcpServer({ surface: "full" }, (message) => sent.push(message));
  try {
    await server.receive({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, (m) =>
      sent.push(m),
    );
    for (let i = 0; i < 100 && !sent.some((m) => m.id === 1); i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.ok(
      sent
        .find((m) => m.id === 1)
        .result.tools.some((tool) => tool.name === "graft_remote_readiness"),
    );
    await server.receive(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "graft_remote_readiness",
          arguments: {
            remote: "box",
            site: "app.example.test",
            account: "owner@example.test",
          },
        },
      },
      (m) => sent.push(m),
    );
    for (let i = 0; i < 100 && !sent.some((m) => m.id === 2); i++)
      await new Promise((done) => setTimeout(done, 10));
    const reply = sent.find((m) => m.id === 2);
    assert.equal(reply.error, undefined);
    const parsed = JSON.parse(reply.result.content[0].text);
    assert.equal(parsed.status, "READY_DELEGATED_AUTH");
    assert.equal(parsed.framing, "groundwork-fallback");
    assert.match(parsed.unresolvedGap, /remains unresolved/);
    assert.equal(JSON.stringify(sent).includes(SECRET), false);
  } finally {
    await server.close();
  }
});

async function delegatedDeviceToken(service, deviceId, account) {
  const start = await postJson(service.origin, "/delegated/device/start", { deviceId, account });
  await postJson(service.origin, "/delegated/device/approve", {
    userCode: start.body.userCode,
    deviceId,
  });
  const token = await postJson(service.origin, "/delegated/device/token", {
    deviceCode: start.body.deviceCode,
  });
  return token.body.accessToken;
}

async function assertDelegatedCarryover(service, dataDir, env, account) {
  await writePolicy(dataDir, [{ site: service.site, account, mode: "delegated-auth" }]);
  const readiness = await assessRemoteReadiness({
    name: "box",
    site: service.site,
    account,
    dataDir,
    env,
  });
  assert.equal(readiness.status, "READY_DELEGATED_AUTH");
  const source = "source-device";
  const destination = "destination-device";
  const sourceToken = await delegatedDeviceToken(service, source, account);
  const destToken = await delegatedDeviceToken(service, destination, account);
  assert.notEqual(sourceToken, destToken);
  const sourceHeaders = { authorization: `Bearer ${sourceToken}`, "x-device-id": source };
  assert.equal((await getJson(service.origin, "/delegated/resource", sourceHeaders)).status, 200);
  const approvalsBefore = service.counts().delegatedApprovals;

  // The source host sleeps/disconnects: its token is revoked. The destination's delegated token
  // remains its own authorization, with no cookie copy and no second login.
  const revoked = await postJson(service.origin, "/delegated/revoke-source", { deviceId: source });
  assert.ok(revoked.body.revoked >= 1);
  assert.equal((await getJson(service.origin, "/delegated/resource", sourceHeaders)).status, 401);
  const destHeaders = { authorization: `Bearer ${destToken}`, "x-device-id": destination };
  const destRead = await getJson(service.origin, "/delegated/resource", destHeaders);
  assert.equal(destRead.status, 200);
  assert.equal(destRead.body.account, account);
  const requestId = randomUUID();
  const write = await postJson(
    service.origin,
    "/delegated/write",
    { requestId, text: "continue after source sleep" },
    destHeaders,
  );
  assert.equal(write.status, 200);
  assert.equal(write.body.ok, true);
  const replay = await postJson(
    service.origin,
    "/delegated/write",
    { requestId, text: "continue after source sleep" },
    destHeaders,
  );
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.writeNumber, write.body.writeNumber);
  assert.equal(service.counts().delegatedWrites, 1);
  assert.equal(service.counts().delegatedApprovals, approvalsBefore);
  assert.equal(service.counts().webLogins, 0);
}

test("delegated-auth carryover continues on the destination after the source disconnects", async (t) => {
  const home = await tempDir(t, "graft-carryover-delegated-");
  const dataDir = join(home, "data");
  const service = await startLoopbackCarryoverService();
  t.after(() => service.close());
  const daemon = await fakeDaemon(t, { browsers: [EVAL_BROWSERS[0]] });
  const env = { BOX_TOKEN: SECRET };
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"] },
    dataDir,
  );
  await assertDelegatedCarryover(service, dataDir, env, "owner@example.test");
});

async function manualSignInOnDestination(service, account) {
  const source = "source-device";
  const destination = "destination-device";
  const sourceLogin = await postJson(service.origin, "/web/login", { deviceId: source, account });
  const sourceCookie = sourceLogin.headers.get("set-cookie").split(";")[0];
  // A copied cookie is device-bound: it is refused on the destination, never replayed.
  const copied = await getJson(service.origin, "/web/session", {
    cookie: sourceCookie,
    "x-device-id": destination,
  });
  assert.equal(copied.status, 403);
  assert.equal(copied.body.error, "SESSION_DEVICE_BOUND");
  const beforeSignIn = await postJson(
    service.origin,
    "/web/write",
    { requestId: randomUUID(), text: "before sign-in" },
    { cookie: sourceCookie, "x-device-id": destination },
  );
  assert.equal(beforeSignIn.status, 403);
  const destLogin = await postJson(service.origin, "/web/login", {
    deviceId: destination,
    account,
  });
  const destCookie = destLogin.headers.get("set-cookie").split(";")[0];
  const signedIn = await getJson(service.origin, "/web/session", {
    cookie: destCookie,
    "x-device-id": destination,
  });
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.body.account, account);
  return destCookie;
}

async function assertDurableContinuation(service, dataDir, destCookie) {
  const destination = "destination-device";
  const headers = { cookie: destCookie, "x-device-id": destination };
  const taskId = randomUUID();
  const requestId = randomUUID();
  const step = {
    id: "submit-note",
    action: "submit",
    idempotent: false,
    status: "unverified",
    postcondition: { kind: "text", selector: "#status", contains: "Saved" },
  };
  await appendRemoteTaskEvent(
    {
      taskId,
      kind: "tab.action",
      phase: "intent",
      remote: "box",
      requestId,
      host: "mac-fixture",
      profile: { id: "11111111-aaaa-4111-8111-111111111111", name: "eval" },
      summary: { attempts: 1 },
      lastVerifiedStep: step,
    },
    dataDir,
  );
  await assert.rejects(() =>
    postRaw(service.origin, "/web/write", { requestId, text: "once", dropResponse: true }, headers),
  );
  assert.equal(service.counts().webWrites, 1, "the dropped response still committed one write");
  await appendRemoteTaskEvent(
    {
      taskId,
      kind: "tab.action",
      phase: "outcome-unknown",
      remote: "box",
      requestId,
      host: "mac-fixture",
      error: "connection dropped after submit",
      lastVerifiedStep: step,
      uncertain: {
        outcome: "outcome-unknown",
        stepId: step.id,
        reason: "response dropped after commit",
        postcondition: step.postcondition,
        next: "inspect_postcondition",
      },
    },
    dataDir,
  );
  const unknownEntries = await readRemoteTaskJournal(20, dataDir);
  assert.throws(
    () => assertRemoteReplayAllowed({ entries: unknownEntries, remote: "box" }),
    /OUTCOME_UNKNOWN/,
  );
  assert.throws(
    () =>
      assertRemoteReplayAllowed({
        entries: unknownEntries,
        remote: "box",
        requestId: randomUUID(),
      }),
    /Reuse --request-id/,
  );
  assert.doesNotThrow(() =>
    assertRemoteReplayAllowed({ entries: unknownEntries, remote: "box", requestId }),
  );
  const replay = await postJson(service.origin, "/web/write", { requestId, text: "once" }, headers);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.writeNumber, 1);
  assert.equal(service.counts().webWrites, 1, "replay never writes twice");
  const receipt = {
    effect: "confirmed",
    outcome: "changed",
    verification: "not_requested",
    documentEpoch: 2,
  };
  await appendRemoteTaskEvent(
    {
      taskId,
      kind: "tab.action",
      phase: "result",
      remote: "box",
      requestId,
      host: "mac-fixture",
      summary: { ok: true, writes: 1 },
      actionReceipt: receipt,
      lastVerifiedStep: { ...step, status: "verified", receipt },
    },
    dataDir,
  );
  const resolved = await readRemoteTaskJournal(20, dataDir);
  assert.equal(remoteTaskState(resolved, { requestId }).lastVerifiedStep.status, "verified");
  assert.equal(assertRemoteReplayAllowed({ entries: resolved, remote: "box" }).blocked, false);
  const journalRaw = await readFile(join(dataDir, "remote-task-journal.jsonl"), "utf8");
  assert.equal(journalRaw.includes(destCookie.split("=")[1]), false);
  assert.equal(journalRaw.includes(SECRET), false);
}

test("web-session carryover signals one manual /remote-view sign-in and resumes with zero duplicate writes", async (t) => {
  const home = await tempDir(t, "graft-carryover-web-");
  const dataDir = join(home, "data");
  const service = await startLoopbackCarryoverService();
  t.after(() => service.close());
  const daemon = await fakeDaemon(t, { browsers: [EVAL_BROWSERS[0]] });
  const env = { BOX_TOKEN: SECRET };
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"] },
    dataDir,
  );
  const account = "owner@example.test";
  await writePolicy(dataDir, [{ site: service.site, account, mode: "web-session" }]);
  const readiness = await assessRemoteReadiness({
    name: "box",
    site: service.site,
    account,
    dataDir,
    env,
  });
  assert.equal(readiness.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(readiness.handoff.kind, "remote-view");
  assert.equal(readiness.handoff.route, "exact-tab");
  assert.equal(readiness.handoff.requestPath, "/remote-view/requests/<id>");
  assert.match(readiness.nextStep, /\/remote-view/);
  assert.match(readiness.nextStep, /same request id/);
  const destCookie = await manualSignInOnDestination(service, account);
  await assertDurableContinuation(service, dataDir, destCookie);
  assert.equal(service.counts().webLogins, 2, "source once, destination once; no second login");
});

test("readiness separates observed account facts and binds declarations exactly", () => {
  const scope = { site: "app.example.test", account: "owner@example.test" };
  const online = {
    remote: "box",
    hostReachable: true,
    profile: "work",
    profileConnected: true,
    healthOk: true,
    observedAccount: {
      signedIn: true,
      account: "owner@example.test",
      document: { tabId: 1, navigationEpoch: "fixture", url: "https://app.example.test/inbox" },
      evidence: ["account text observed"],
      observedAt: "2026-12-18T00:00:00.000Z",
    },
  };
  const statusOf = (mode, destination = online) =>
    evaluateRemoteReadiness({
      scope,
      destination,
      ...(mode ? { policy: { ...scope, mode, host: "box", profile: "work" } } : {}),
    });
  const ready = statusOf("remote-profile");
  assert.equal(ready.status, "READY_REMOTE_PROFILE");
  assert.equal(ready.ok, true);
  assert.equal(ready.dimensions.transport.state, "Available");
  assert.equal(ready.dimensions.browser.state, "Available");
  assert.equal(ready.dimensions.account.state, "Verified");
  assert.deepEqual(ready.binding, {
    host: "box",
    profile: "work",
    site: "app.example.test",
    account: "owner@example.test",
  });
  const unobserved = statusOf("remote-profile", { ...online, observedAccount: undefined });
  assert.equal(unobserved.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(unobserved.dimensions.account.state, "Unknown");
  const wrongAccount = statusOf("remote-profile", {
    ...online,
    observedAccount: { signedIn: true, account: "other@example.test" },
  });
  assert.equal(wrongAccount.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(wrongAccount.dimensions.account.state, "Needs attention");
  const signedOut = statusOf("remote-profile", {
    ...online,
    observedAccount: { signedIn: false },
  });
  assert.equal(signedOut.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(signedOut.dimensions.account.state, "Needs attention");
  const wrongHostPolicy = evaluateRemoteReadiness({
    scope,
    destination: online,
    policy: { ...scope, mode: "delegated-auth", host: "other-box", profile: "work" },
  });
  assert.equal(wrongHostPolicy.policySource, "default");
  assert.equal(wrongHostPolicy.status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  const boundPolicy = evaluateRemoteReadiness({
    scope,
    destination: online,
    policy: { ...scope, mode: "delegated-auth", host: "box", profile: "work" },
  });
  assert.equal(boundPolicy.policySource, "declared");
  assert.equal(boundPolicy.declaration.bound, true);
  assert.equal(boundPolicy.dimensions.authorization.state, "Verified");
});

test("carryover policy file permissions, duplicates and unknown modes fail closed", async (t) => {
  const scope = { site: "app.example.test", account: "owner@example.test" };
  const dir = await tempDir(t, "graft-carryover-policy-");
  const path = await writePolicy(dir, [{ ...scope, mode: "delegated-auth" }]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readCarryoverPolicies(dir), [
    { ...scope, mode: "delegated-auth", host: "box", profile: "eval" },
  ]);
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      scopes: [{ ...scope, mode: "remote-profile", host: "box", profile: "eval" }],
    }),
  );
  assert.deepEqual(await readCarryoverPolicies(dir), [
    { ...scope, mode: "remote-profile", host: "box", profile: "eval" },
  ]);
  await writePolicy(dir, [{ ...scope, mode: "delegated-auth" }]);
  await writeFile(path, JSON.stringify({ version: 1, scopes: [{ ...scope, mode: "bad" }] }));
  await assert.rejects(() => readCarryoverPolicies(dir), /mode/);
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      scopes: [
        { ...scope, mode: "web-session" },
        { ...scope, mode: "unsupported" },
      ],
    }),
  );
  await assert.rejects(() => readCarryoverPolicies(dir), /duplicate/);
  if (process.platform !== "win32") {
    await writeFile(path, JSON.stringify({ version: 1, scopes: [] }));
    await chmod(path, 0o644);
    await assert.rejects(() => readCarryoverPolicies(dir), /must be 600/);
  }
});
