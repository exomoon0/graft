// P0.3/P1.6: every CLI command declares its execution location; --host routes the audit
// commands remotely or fails explicitly (never silently reading local files); SDK reports
// executionHost, browserIdentity and definitionSource explicitly.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { graftCommands } from "../dist/commands.js";
import { DaemonHost } from "../dist/host.js";
import { EXECUTION_LOCATIONS } from "../dist/execution-location.js";
import { addRemote } from "../dist/remotes.js";
import { connect } from "../dist/sdk.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const TOKEN = "execution-location-remote-token";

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

function approvalsReply(message) {
  if (message.action === "url")
    return {
      kind: "core.approvals.result",
      ok: true,
      action: "url",
      result: { url: "http://127.0.0.1:4781/approvals#token=remote-token" },
    };
  if (message.action === "state")
    return {
      kind: "core.approvals.result",
      ok: true,
      action: "state",
      count: 1,
      entries: [
        {
          id: "wremote000000000000001",
          message: "Remote sign-in",
          site: "remote.example",
          request: { id: "wremote000000000000001", kind: "auth", message: "Remote sign-in" },
        },
      ],
    };
  if (message.action === "takeover")
    return {
      kind: "core.approvals.result",
      ok: true,
      action: "takeover",
      result: {
        ok: true,
        action: "takeover",
        humanControl: true,
        viewerUrl: "https://remote.example/remote-view/requests/wremote000000000000001",
      },
    };
  if (message.action === "handback")
    return {
      kind: "core.approvals.result",
      ok: true,
      action: "handback",
      result: { ok: true, action: "handback", released: true, resolved: false },
    };
  return {
    kind: "core.approvals.result",
    ok: true,
    action: message.action,
    result: { ok: true, action: message.action, resolved: true },
  };
}

function patchesReply(message) {
  const base = {
    kind: "core.patches.result",
    ok: true,
    url: "http://127.0.0.1:4444/patches/",
    origin: "http://127.0.0.1:4444",
  };
  if (message.action === "url") return base;
  if (message.action === "open")
    return {
      ...base,
      slug: message.slug,
      patches: [{ slug: message.slug, url: `http://127.0.0.1:4444/patches/${message.slug}/` }],
    };
  return {
    ...base,
    patches: [{ slug: "remote-only", url: "http://127.0.0.1:4444/patches/remote-only/" }],
  };
}

function triggersReply(message, triggers) {
  if (message.action === "list") return { kind: "core.triggers.result", ok: true, triggers };
  if (message.action === "create") {
    const trigger = {
      id: "t-remote",
      on: message.on,
      match: message.match,
      ...(message.run ? { run: message.run } : {}),
      ...(message.webhook ? { webhook: message.webhook } : {}),
      createdAt: "2026-12-18T00:00:00.000Z",
    };
    triggers.push(trigger);
    return { kind: "core.triggers.result", ok: true, trigger };
  }
  const index = triggers.findIndex((item) => item.id === message.id);
  if (index >= 0) triggers.splice(index, 1);
  return {
    kind: "core.triggers.result",
    ok: index >= 0,
    removed: index >= 0,
    ...(index >= 0 ? {} : { error: `No trigger ${message.id}.` }),
  };
}

function waitingReply() {
  return {
    kind: "core.waiting.result",
    entries: [
      {
        id: "wremote000000000000001",
        message: "Remote sign-in",
        kind: "auth",
        since: "2026-12-18T00:00:00.000Z",
        tabId: 11,
        url: "https://remote.example/login",
        request: { id: "wremote000000000000001", kind: "auth", message: "Remote sign-in" },
      },
    ],
  };
}

function remoteReply(message, state) {
  if (message.kind === "core.tool.call")
    return { kind: "core.tool.result", isError: false, content: [{ type: "text", text: "[]" }] };
  if (message.kind === "core.waiting") return waitingReply();
  if (message.kind === "core.approvals") return approvalsReply(message);
  if (message.kind === "core.patches") return patchesReply(message);
  if (message.kind === "core.triggers") return triggersReply(message, state.triggers);
  if (message.kind === "core.sites")
    return {
      kind: "core.sites.result",
      ok: true,
      sites: [
        {
          site: "remote.example",
          operations: 2,
          updated: "2026-12-18T00:00:00.000Z",
          abilities: ["remoteAbility"],
        },
      ],
    };
  if (message.kind === "core.site-account")
    return {
      kind: "core.site-account.result",
      ok: true,
      site: message.site,
      ...(message.account ? { account: message.account } : {}),
      observed: {
        site: message.site,
        signedIn: true,
        ...(message.account ? { account: message.account } : {}),
        evidence: ["remote observation"],
      },
    };
  if (message.kind === "core.ping" || message.kind === "ping")
    return { kind: "core.ping.result", ok: true };
  return undefined;
}

async function fakeRemoteDaemon(t) {
  const requests = [];
  const triggers = [];
  const state = { triggers };
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, callback) => {
      if (info.req.headers.authorization !== `Bearer ${TOKEN}`) return callback(false, 401, "No");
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
      const body = remoteReply(message, state);
      if (body) socket.send(JSON.stringify({ requestId: message.requestId, ...body }));
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${server.address().port}/core/v1`, requests, triggers };
}

test("every CLI command declares one of the execution locations", () => {
  const commands = graftCommands(new DaemonHost());
  assert.ok(commands.length > 50);
  for (const command of commands) {
    assert.ok(
      EXECUTION_LOCATIONS.includes(command.executionLocation),
      `${command.name} has an execution location`,
    );
    assert.ok(
      ["routes", "reject", "explicit"].includes(command.executionRemote),
      `${command.name} declares remote support`,
    );
  }
  const byName = new Map(commands.map((command) => [command.name, command]));
  assert.equal(byName.get("approvals").executionLocation, "selected-daemon");
  assert.equal(byName.get("trigger").executionLocation, "selected-daemon");
  assert.equal(byName.get("tab").executionLocation, "explicit-source-and-destination");
  assert.equal(byName.get("call").executionLocation, "local-data-with-remote-browser");
  assert.equal(byName.get("journal").executionRemote, "reject");
});

async function setupRemoteHome(t, prefix) {
  const home = await tempDir(t, prefix);
  const dataDir = join(home, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const daemon = await fakeRemoteDaemon(t);
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"], profile: "eval" },
    dataDir,
  );
  return { home, dataDir, daemon, env: { BOX_TOKEN: TOKEN } };
}

async function seedLocalDecoys(home, dataDir) {
  await writeFile(
    join(dataDir, "triggers.json"),
    JSON.stringify({
      version: 1,
      triggers: [
        {
          id: "t-local",
          on: "url",
          match: "local",
          webhook: "https://local.example/x",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    { mode: 0o600 },
  );
  await mkdir(join(dataDir, "patches", "local-only"), { recursive: true });
  await writeFile(join(dataDir, "patches", "local-only", "index.html"), "<p>local</p>");
  await mkdir(join(home, "site-to-api", "sites", "local.example"), { recursive: true });
  await writeFile(
    join(home, "site-to-api", "sites", "local.example", "model.json"),
    JSON.stringify({
      version: 1,
      site: "local.example",
      title: "Local",
      generatedAt: "2026-01-01T00:00:00.000Z",
      origins: ["https://local.example"],
      security: [],
      operations: [
        {
          id: "localOp",
          summary: "x",
          method: "GET",
          origin: "https://local.example",
          path: "/api",
          kind: "rest",
          params: [],
          responses: {},
          role: "read",
          security: [],
          dependencies: [],
          confidence: 1,
          bucket: "high",
          flags: [],
          sampleCount: 1,
          sources: [],
          pageUrls: [],
          samples: [],
        },
      ],
      pages: [],
      channels: [],
      components: {},
      noise: [],
      stats: { exchanges: 1, kept: 1, captures: [] },
    }),
  );
}

test("--host routes approvals and attention actions remotely and rejects the loopback inbox", async (t) => {
  const { home, daemon, env } = await setupRemoteHome(t, "graft-exec-loc-approvals-");
  const approvals = await graft(home, ["approvals", "list", "--host", "box", "--json"], env);
  assert.equal(approvals.code, 0, approvals.stdout + approvals.stderr);
  assert.match(approvals.stdout, /Remote sign-in/);
  assert.match(approvals.stdout, /wremote000000000000001/);
  const takeover = await graft(
    home,
    ["approvals", "takeover", "wremote000000000000001", "--host", "box", "--json"],
    env,
  );
  assert.equal(takeover.code, 0, takeover.stdout + takeover.stderr);
  assert.match(takeover.stdout, /remote\.example\/remote-view\/requests/);
  const handback = await graft(
    home,
    ["approvals", "handback", "wremote000000000000001", "--host", "box", "--json"],
    env,
  );
  assert.equal(handback.code, 0, handback.stdout + handback.stderr);
  assert.match(handback.stdout, /"released":true/);
  const attentionList = await graft(home, ["attention", "list", "--host", "box", "--json"], env);
  assert.equal(attentionList.code, 0, attentionList.stdout + attentionList.stderr);
  assert.equal(JSON.parse(attentionList.stdout).entries[0].request.id, "wremote000000000000001");
  const attentionTake = await graft(
    home,
    ["attention", "takeover", "wremote000000000000001", "--host", "box", "--json"],
    env,
  );
  assert.equal(attentionTake.code, 0, attentionTake.stdout + attentionTake.stderr);
  assert.match(attentionTake.stdout, /remote\.example\/remote-view\/requests/);
  const attentionBack = await graft(
    home,
    ["attention", "handback", "wremote000000000000001", "--host", "box", "--json"],
    env,
  );
  assert.equal(attentionBack.code, 0, attentionBack.stdout + attentionBack.stderr);
  assert.match(attentionBack.stdout, /"released": true/);
  const openInbox = await graft(home, ["approvals", "open", "--host", "box"], env);
  assert.equal(openInbox.code, 1);
  assert.match(openInbox.stderr, /EXECUTION_LOCATION_UNSUPPORTED/);
  assert.match(openInbox.stderr, /loopback-only/);
  assert.match(openInbox.stderr, /GRAFT_LISTEN_TAILNET=1 or a private P2P bind/);
  assert.ok(
    daemon.requests.some((message) => message.kind === "core.approvals"),
    "approvals actually talked to the remote daemon",
  );
});

test("--host routes patches, trigger and sites remotely; local-only commands fail explicitly", async (t) => {
  const { home, dataDir, daemon, env } = await setupRemoteHome(t, "graft-exec-loc-data-");
  await seedLocalDecoys(home, dataDir);
  const patches = await graft(home, ["patches", "list", "--host", "box", "--json"], env);
  assert.equal(patches.code, 0, patches.stdout + patches.stderr);
  assert.match(patches.stdout, /remote-only/);
  assert.doesNotMatch(patches.stdout, /local-only/);
  const patchUrl = await graft(home, ["patches", "url", "--host", "box"], env);
  assert.equal(patchUrl.code, 0, patchUrl.stderr);
  assert.match(patchUrl.stdout, /127\.0\.0\.1:4444\/patches\//);
  const triggers = await graft(home, ["trigger", "list", "--host", "box", "--json"], env);
  assert.equal(triggers.code, 0, triggers.stdout + triggers.stderr);
  assert.deepEqual(JSON.parse(triggers.stdout), []);
  const created = await graft(
    home,
    [
      "trigger",
      "create",
      "--host",
      "box",
      "--on",
      "url",
      "--match",
      "remote.example",
      "--webhook",
      "https://hooks.example.test/x",
      "--json",
    ],
    env,
  );
  assert.equal(created.code, 0, created.stdout + created.stderr);
  assert.equal(JSON.parse(created.stdout).id, "t-remote");
  assert.equal(daemon.triggers.length, 1);
  const listed = await graft(home, ["trigger", "list", "--host", "box", "--json"], env);
  assert.equal(listed.code, 0);
  assert.equal(JSON.parse(listed.stdout)[0].id, "t-remote");
  const deleted = await graft(home, ["trigger", "delete", "t-remote", "--host", "box"], env);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.equal(daemon.triggers.length, 0);
  const sites = await graft(home, ["sites", "--host", "box", "--json"], env);
  assert.equal(sites.code, 0, sites.stdout + sites.stderr);
  assert.equal(JSON.parse(sites.stdout)[0].site, "remote.example");
  const refused = await graft(home, ["journal", "--host", "box"], env);
  assert.equal(refused.code, 1);
  assert.match(refused.stdout + refused.stderr, /EXECUTION_LOCATION_UNSUPPORTED/);
});

test("SDK reports executionHost, browserIdentity and definitionSource, and routes sites() remotely", async (t) => {
  const home = await tempDir(t, "graft-sdk-ownership-");
  const dataDir = join(home, "data");
  const daemon = await fakeRemoteDaemon(t);
  await addRemote(
    { name: "box", url: daemon.url, tokenEnv: "BOX_TOKEN", profiles: ["eval"], profile: "eval" },
    dataDir,
  );
  const previousData = process.env.GRAFT_DATA_DIR;
  const previousSite = process.env.SITE_TO_API_HOME;
  const previousToken = process.env.BOX_TOKEN;
  process.env.GRAFT_DATA_DIR = dataDir;
  process.env.SITE_TO_API_HOME = join(home, "site-to-api");
  process.env.BOX_TOKEN = TOKEN;
  t.after(() => {
    if (previousData === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previousData;
    if (previousSite === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previousSite;
    if (previousToken === undefined) delete process.env.BOX_TOKEN;
    else process.env.BOX_TOKEN = previousToken;
  });
  const remote = await connect({ host: "box", browser: "eval" });
  assert.equal(remote.executionHost, "box");
  assert.equal(remote.browserIdentity, "eval");
  assert.equal(remote.definitionSource, "remote");
  assert.deepEqual(remote.ownership(), {
    executionHost: "box",
    browserIdentity: "eval",
    definitionSource: "remote",
  });
  const sites = await remote.sites();
  assert.deepEqual(sites, [
    {
      site: "remote.example",
      operations: 2,
      updated: "2026-12-18T00:00:00.000Z",
      abilities: ["remoteAbility"],
    },
  ]);
  assert.ok(daemon.requests.some((message) => message.kind === "core.sites"));
  remote.close();
});
