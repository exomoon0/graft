// P0.4: `graft remote declare` writes exact host+profile+site+account declarations without
// hand-editing JSON, and readiness exposes observed account facts + bound dimensions.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { addRemote } from "../dist/remotes.js";
import { carryoverPolicyPath } from "../dist/remote-readiness.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = "declare-remote-token";
const SCOPE = { site: "app.example.test", account: "owner@example.test" };

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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

async function fakeDaemon(t) {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, callback) => {
      if (info.req.headers.authorization !== `Bearer ${SECRET}`) return callback(false, 401, "No");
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
      const reply = (body) =>
        socket.send(JSON.stringify({ requestId: message.requestId, ...body }));
      if (message.kind === "core.health")
        return reply({
          kind: "core.health.result",
          ok: true,
          daemon: true,
          extension: true,
          engine: true,
          protocolVersion: SUPPORTED_PROTOCOL_VERSION,
          ms: 1,
        });
      if (message.kind === "core.browsers")
        return reply({
          kind: "core.browsers.result",
          browsers: [
            {
              clientInstanceId: "11111111-aaaa-4111-8111-111111111111",
              name: "eval",
              tabs: 1,
              sites: [],
            },
            {
              clientInstanceId: "22222222-bbbb-4222-8222-222222222222",
              name: "work",
              tabs: 0,
              sites: [],
            },
          ],
        });
      if (message.kind === "core.site-account")
        return reply({
          kind: "core.site-account.result",
          ok: true,
          site: message.site,
          ...(message.account ? { account: message.account } : {}),
          observed: {
            site: message.site,
            signedIn: true,
            ...(message.account ? { account: message.account } : {}),
            evidence: ["active account control"],
            document: {
              tabId: 17,
              navigationEpoch: "fixture-signed-in-document",
              url: `https://${message.site}/dashboard`,
            },
            observedAt: "2026-12-18T00:00:00.000Z",
          },
        });
      if (message.kind === "core.ping" || message.kind === "ping")
        return reply({ kind: "core.ping.result", ok: true });
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${server.address().port}/core/v1` };
}

test("CLI remote declare binds exact host+profile+site+account and exposes observed facts", async (t) => {
  const home = await tempDir(t, "graft-readiness-declare-");
  const dataDir = join(home, "data");
  const daemon = await fakeDaemon(t);
  const env = { BOX_TOKEN: SECRET };
  await addRemote(
    {
      name: "box",
      url: daemon.url,
      tokenEnv: "BOX_TOKEN",
      profiles: ["eval", "work"],
      profile: "eval",
    },
    dataDir,
  );
  const declared = await graft(
    home,
    [
      "remote",
      "declare",
      "box",
      "--site",
      SCOPE.site,
      "--account",
      SCOPE.account,
      "--mode",
      "remote-profile",
      "--profile",
      "eval",
      "--json",
    ],
    env,
  );
  assert.equal(declared.code, 0, declared.stdout + declared.stderr);
  const policy = JSON.parse(declared.stdout);
  assert.deepEqual(policy, {
    site: SCOPE.site,
    account: SCOPE.account,
    mode: "remote-profile",
    host: "box",
    profile: "eval",
  });
  const path = carryoverPolicyPath(dataDir);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.scopes, [policy]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const ready = await graft(
    home,
    ["remote", "readiness", "box", "--site", SCOPE.site, "--account", SCOPE.account, "--json"],
    env,
  );
  assert.equal(ready.code, 0, ready.stdout + ready.stderr);
  const body = JSON.parse(ready.stdout);
  assert.equal(body.status, "READY_REMOTE_PROFILE");
  assert.equal(body.dimensions.transport.state, "Available");
  assert.equal(body.dimensions.browser.state, "Available");
  assert.equal(body.dimensions.authorization.state, "Verified");
  assert.equal(body.dimensions.account.state, "Verified");
  assert.equal(body.destination.observedAccount.signedIn, true);
  assert.deepEqual(body.binding, {
    host: "box",
    profile: "eval",
    site: SCOPE.site,
    account: SCOPE.account,
  });

  // A declaration bound to another host does not authorize this exact target.
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      scopes: [{ ...SCOPE, mode: "remote-profile", host: "other-box", profile: "eval" }],
    }),
    { mode: 0o600 },
  );
  if (process.platform !== "win32") await chmod(path, 0o600);
  const fallback = await graft(
    home,
    ["remote", "readiness", "box", "--site", SCOPE.site, "--account", SCOPE.account, "--json"],
    env,
  );
  assert.equal(fallback.code, 1);
  assert.equal(JSON.parse(fallback.stdout).status, "NEEDS_ONE_TIME_REMOTE_SIGNIN");
  assert.equal(JSON.parse(fallback.stdout).policySource, "default");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
});
