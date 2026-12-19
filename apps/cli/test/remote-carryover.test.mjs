// Scoped per-site session carryover CLI/MCP orchestration and exclusion policy: explicit
// approval gating, redacted structured receipts, fallback visibility, and excluded-site fail
// closed. No daemon, Chrome or live credentials.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { graftCommands } from "../dist/commands.js";
import { startMcpServer } from "../dist/mcp.js";
import { GRAFT_REMOTE_CARRYOVER_TOOL } from "../dist/mcp-carryover.js";
import { addRemote } from "../dist/remotes.js";
import {
  formatRemoteCarryover,
  resolveLocalCarryoverProfile,
  runRemoteCarryover,
} from "../dist/remote-carryover.js";
import {
  carryoverPolicyPath,
  evaluateRemoteReadiness,
  excludeCarryoverSite,
  readCarryoverExclusions,
  readCarryoverPolicies,
  unexcludeCarryoverSite,
  writeCarryoverPolicies,
} from "../dist/remote-readiness.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const REQUEST_ID = "w0123456789abcdef0123";
const PUBLIC_KEY = "A".repeat(43);
const GRANT = "graft-carryover-grant.v1.payload.signature";
const LOCAL_INFO = { hostName: "mac-host", grantPublicKey: "L".repeat(43) };
const REMOTE_INFO = { hostName: "box-host", grantPublicKey: "R".repeat(43) };
const BINDING = {
  version: 1,
  operation: "site-carryover",
  host: "box-host",
  profile: "eval",
  site: "x.com",
  account: "@acct",
  requestId: REQUEST_ID,
};
const ENVELOPE = {
  version: 1,
  cipher: "aes-256-gcm",
  kdf: "x25519-hkdf-sha256",
  publicKey: "B".repeat(43),
  iv: Buffer.alloc(12, 1).toString("base64"),
  authTag: Buffer.alloc(16, 2).toString("base64"),
  ciphertext: Buffer.from("ciphertext-only-no-plaintext").toString("base64"),
  createdAt: 42,
  meta: { origins: 1, cookies: 2, localStorageEntries: 1, sessionStorageEntries: 0 },
};
const SUMMARY = {
  origins: 1,
  cookies: 2,
  localStorageEntries: 1,
  sessionStorageEntries: 0,
  importedCookies: 2,
};

async function tempDir(t, prefix = "graft-cli-carryover-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeClient(handlers, approvals) {
  const calls = [];
  return {
    calls,
    client: {
      async carryover(body) {
        calls.push(body);
        const handler = handlers[body.action];
        if (!handler) throw new Error(`unexpected carryover action ${body.action}`);
        return await handler(body);
      },
      ...(approvals
        ? {
            async approvals(body) {
              return await approvals(body);
            },
          }
        : {}),
    },
  };
}

function happyHandlers(overrides = {}, info = REMOTE_INFO) {
  return {
    info: () => ({ ok: true, result: info }),
    prepare: (body) => ({
      ok: true,
      result: {
        sessionId: "session-1",
        publicKey: PUBLIC_KEY,
        binding: BINDING,
        expiresAt: 1_800_000_060_000,
        targetHost: info.hostName,
        profile: "eval",
        tabId: 7,
        grant: GRANT,
        grantIssuer: info.hostName,
        grantIssuerPublicKey: info.grantPublicKey,
      },
      ...(overrides.prepare ? overrides.prepare(body) : {}),
    }),
    export: (body) => ({
      ok: true,
      result: {
        publicKey: ENVELOPE.publicKey,
        envelope: ENVELOPE,
        binding: BINDING,
        summary: {
          origins: 1,
          cookies: 2,
          localStorageEntries: 1,
          sessionStorageEntries: 0,
          skippedCookies: 1,
        },
      },
      ...(overrides.export ? overrides.export(body) : {}),
    }),
    import: (body) => ({
      ok: true,
      result: {
        version: 1,
        ok: true,
        operation: "site-carryover",
        outcome: "verified-signed-in",
        binding: BINDING,
        summary: SUMMARY,
        observed: { signedIn: true, account: "@acct", evidence: ["account text observed"] },
        verifiedAccount: "@acct",
        requestResolved: true,
      },
      ...(overrides.import ? overrides.import(body) : {}),
    }),
  };
}

function runInput(local, remote, overrides = {}) {
  return {
    local: local.client,
    remote: remote.client,
    remoteName: "box",
    requestId: REQUEST_ID,
    site: "x.com",
    account: "@acct",
    profile: "mac-profile",
    dataDir: overrides.dataDir ?? join(tmpdir(), "graft-cli-carryover-absent"),
    ...overrides,
  };
}

test("ask surfaces the destination /approvals requirement and stops before export/import", async () => {
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(
    happyHandlers(
      {
        prepare: () => ({
          ok: false,
          error:
            "CARRYOVER_APPROVAL_REQUIRED: human approval is required in /approvals for this exact carryover scope",
        }),
      },
      REMOTE_INFO,
    ),
  );
  await assert.rejects(
    () => runRemoteCarryover(runInput(local, remote)),
    /CARRYOVER_APPROVAL_REQUIRED.*\/approvals/,
  );
  assert.deepEqual(
    remote.calls.map((call) => call.action),
    ["info", "prepare"],
  );
  assert.deepEqual(
    local.calls.map((call) => call.action),
    ["info"],
  );
});

test("approval-required errors include the exact clickable remote /approvals URL", async () => {
  const url = "http://100.64.12.34:4781/approvals#token=abc123_XYZ";
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(
    happyHandlers(
      {
        prepare: () => ({
          ok: false,
          error:
            "CARRYOVER_APPROVAL_REQUIRED: human approval is required in /approvals for this exact carryover scope",
        }),
      },
      REMOTE_INFO,
    ),
    async (body) => {
      assert.deepEqual(body, { action: "url" });
      return { ok: true, result: { url } };
    },
  );
  await assert.rejects(
    () => runRemoteCarryover(runInput(local, remote)),
    (error) => {
      assert.match(error.message, /CARRYOVER_APPROVAL_REQUIRED/);
      assert.ok(error.message.includes(url), error.message);
      assert.match(error.message, /approve the carryover request, then retry/);
      return true;
    },
  );
  assert.deepEqual(
    remote.calls.map((call) => call.action),
    ["info", "prepare"],
  );
});

test("excluded site fails closed before prepare/export/import", async (t) => {
  const dir = await tempDir(t);
  await writeFile(
    join(dir, "remote-carryover.json"),
    JSON.stringify({ version: 1, scopes: [], excludedSites: ["x.com"] }),
    { mode: 0o600 },
  );
  const local = fakeClient({});
  const remote = fakeClient({});
  await assert.rejects(
    () => runRemoteCarryover(runInput(local, remote, { dataDir: dir })),
    /SITE_EXCLUDED/,
  );
  assert.equal(local.calls.length, 0);
  assert.equal(remote.calls.length, 0);
});

test("happy path orchestrates info -> prepare -> export -> import and returns a redacted receipt", async (t) => {
  const dir = await tempDir(t);
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(happyHandlers({}, REMOTE_INFO));
  const receipt = await runRemoteCarryover(runInput(local, remote, { dataDir: dir }));
  assert.equal(receipt.outcome, "verified-signed-in");
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verifiedAccount, "@acct");
  assert.equal(receipt.requestResolved, true);
  assert.deepEqual(
    remote.calls.map((call) => call.action),
    ["info", "prepare", "import"],
  );
  assert.deepEqual(
    local.calls.map((call) => call.action),
    ["info", "export"],
  );
  const prepare = remote.calls[1];
  const exportCall = local.calls[1];
  const importCall = remote.calls[2];
  for (const call of [...local.calls, ...remote.calls]) {
    assert.equal("approve" in call, false);
    assert.equal("approved" in call, false);
  }
  assert.equal(prepare.host, "box");
  assert.equal(prepare.sourceHost, "mac-host");
  assert.equal(prepare.sourceProfile, "mac-profile");
  assert.equal(exportCall.grant, GRANT);
  assert.equal(exportCall.sourceProfile, "mac-profile");
  assert.equal(exportCall.host, "box");
  assert.equal("tabId" in exportCall, false, "source export resolves its own site tab by default");
  assert.equal(importCall.grant, GRANT);
  assert.equal(importCall.sessionId, "session-1");
  const trustPath = join(dir, "carryover-grant-trust.json");
  assert.equal((await stat(trustPath)).mode & 0o777, 0o600);
  const trust = JSON.parse(await readFile(trustPath, "utf8"));
  assert.deepEqual(trust.issuers, [{ host: "box-host", publicKey: REMOTE_INFO.grantPublicKey }]);
  const text = JSON.stringify(receipt);
  assert.equal(text.includes("ciphertext-only-no-plaintext"), false);
  assert.equal(text.includes("envelope"), false);
  const line = formatRemoteCarryover(receipt);
  assert.match(line, /verified signed-in/);
  assert.match(line, /x\.com/);
  assert.equal(line.includes("ciphertext"), false);
});

test("fallback receipt is visible, non-successful and points at the live hand-off", async () => {
  const fallbackReceipt = {
    version: 1,
    ok: false,
    operation: "site-carryover",
    outcome: "fallback",
    binding: BINDING,
    summary: SUMMARY,
    observed: { signedIn: false, challenge: "two-factor", evidence: ["two-factor wording"] },
    fallback: {
      kind: "live-handoff",
      reason: "two-factor",
      url: "https://box.tailnet.ts.net/handoff/live-1",
      requestPath: `/remote-view/requests/${REQUEST_ID}`,
    },
    detail: "carried session was not verified (two-factor); opened a live hand-off view instead",
  };
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(
    happyHandlers({ import: () => ({ result: fallbackReceipt }) }, REMOTE_INFO),
  );
  const receipt = await runRemoteCarryover(runInput(local, remote));
  assert.equal(receipt.ok, false);
  assert.equal(receipt.outcome, "fallback");
  assert.equal(receipt.fallback.kind, "live-handoff");
  assert.equal(receipt.fallback.reason, "two-factor");
  assert.match(receipt.fallback.url, /^https:\/\/box\.tailnet\.ts\.net\/handoff\//);
  const line = formatRemoteCarryover(receipt);
  assert.match(line, /fallback \(two-factor\)/);
  assert.match(line, /live hand-off: https:\/\/box\.tailnet\.ts\.net\/handoff\//);
});

test("remote error messages are scrubbed and never echo the envelope", async () => {
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(
    happyHandlers(
      {
        prepare: () => ({
          ok: false,
          error: "SITE_EXCLUDED: x.com Bearer top-secret-token-value",
        }),
      },
      REMOTE_INFO,
    ),
  );
  await assert.rejects(
    () => runRemoteCarryover(runInput(local, remote)),
    (error) => {
      assert.match(error.message, /SITE_EXCLUDED/);
      assert.equal(error.message.includes("top-secret-token-value"), false);
      return true;
    },
  );
});

test("exclusion policy list round-trips, preserves declarations and enforces 0600", async (t) => {
  const dir = await tempDir(t);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeCarryoverPolicies(
    [{ site: "x.com", account: "@acct", mode: "web-session", host: "box", profile: "eval" }],
    dir,
  );
  const excluded = await excludeCarryoverSite("google.com", dir);
  assert.deepEqual(excluded, ["google.com"]);
  assert.deepEqual(await readCarryoverExclusions(dir), ["google.com"]);
  assert.deepEqual(await readCarryoverPolicies(dir), [
    { site: "x.com", account: "@acct", mode: "web-session", host: "box", profile: "eval" },
  ]);
  const path = carryoverPolicyPath(dir);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.excludedSites, ["google.com"]);
  assert.equal(stored.scopes.length, 1);
  assert.deepEqual(await excludeCarryoverSite("https://mail.google.com/inbox", dir), [
    "google.com",
    "mail.google.com",
  ]);
  assert.deepEqual(await unexcludeCarryoverSite("google.com", dir), ["mail.google.com"]);
  const report = evaluateRemoteReadiness({
    scope: { site: "mail.google.com", account: "owner@example.test" },
    destination: {
      remote: "box",
      hostReachable: true,
      profile: "eval",
      profileConnected: true,
      healthOk: true,
    },
    excludedSites: await readCarryoverExclusions(dir),
  });
  assert.equal(report.status, "UNSUPPORTED_CARRYOVER");
  assert.match(report.reason, /exclusion list/);
});

test("CLI help and exclusion subcommands are wired without a daemon", async (t) => {
  const command = graftCommands({}).find((item) => item.name === "remote");
  assert.match(command.help, /graft remote carryover/);
  assert.match(command.help, /graft remote exclude/);
  assert.match(command.help, /\/approvals/);
  assert.doesNotMatch(command.help, /--approve/);
  const home = await tempDir(t);
  const env = {
    ...process.env,
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "sites"),
    BROWSERKIT_HOME: join(home, "bk"),
  };
  const excluded = await run(process.execPath, [cli, "remote", "exclude", "google.com", "--json"], {
    env,
  });
  assert.equal(JSON.parse(excluded.stdout).excludedSites[0], "google.com");
  const listed = await run(process.execPath, [cli, "remote", "exclusions", "--json"], { env });
  assert.deepEqual(JSON.parse(listed.stdout).excludedSites, ["google.com"]);
  const removed = await run(
    process.execPath,
    [cli, "remote", "unexclude", "google.com", "--json"],
    {
      env,
    },
  );
  assert.deepEqual(JSON.parse(removed.stdout).excludedSites, []);
});

function fakeCoreDaemon(t, { token, handler }) {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    ...(token
      ? {
          verifyClient: (info, callback) => {
            if (info.req.headers.authorization !== `Bearer ${token}`)
              return callback(false, 401, "No");
            callback(true);
          },
        }
      : {}),
  });
  server.on("connection", (socket) => {
    const invite = randomBytes(24).toString("base64url");
    if (token) socket.send(JSON.stringify({ kind: "core.invite", token: invite }));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        if (token && message.token !== invite) return socket.close(1008, "AUTHENTICATION_FAILED");
        socket.send(
          JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION }),
        );
        return;
      }
      if (message.kind === "core.carryover") {
        const reply = handler(message);
        socket.send(
          JSON.stringify({
            kind: "core.carryover.result",
            requestId: message.requestId,
            ...reply,
          }),
        );
      }
    });
  });
  return new Promise((resolve) => {
    server.once("listening", () =>
      resolve({
        url: `ws://127.0.0.1:${server.address().port}/core/v1`,
        close: async () => {
          for (const socket of server.clients) socket.terminate();
          await new Promise((done) => server.close(done));
        },
      }),
    );
  });
}

async function mcpCarryoverFixture(t) {
  const home = await tempDir(t, "graft-cli-carryover-mcp-");
  const dataDir = join(home, "data");
  const previous = process.env.GRAFT_DATA_DIR;
  process.env.GRAFT_DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previous;
  });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const local = await fakeCoreDaemon(t, {
    handler: (message) => {
      if (message.action === "info")
        return { ok: true, action: message.action, result: LOCAL_INFO };
      return {
        ok: true,
        action: message.action,
        result: {
          publicKey: ENVELOPE.publicKey,
          envelope: ENVELOPE,
          binding: BINDING,
          summary: {
            origins: 1,
            cookies: 2,
            localStorageEntries: 1,
            sessionStorageEntries: 0,
            skippedCookies: 1,
          },
        },
      };
    },
  });
  t.after(() => local.close());
  await writeFile(
    join(dataDir, "core-connection.json"),
    JSON.stringify({
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      endpoint: local.url,
      token: "local-core-token",
      pid: 1,
    }),
    { mode: 0o600 },
  );
  const SECRET_TOKEN = "mcp-remote-secret-token";
  const remote = await fakeCoreDaemon(t, {
    token: SECRET_TOKEN,
    handler: (message) => {
      if (message.action === "info")
        return { ok: true, action: message.action, result: REMOTE_INFO };
      if (message.action === "prepare")
        return {
          ok: true,
          action: message.action,
          result: {
            sessionId: "session-1",
            publicKey: PUBLIC_KEY,
            binding: BINDING,
            expiresAt: 1_800_000_060_000,
            targetHost: "box-host",
            profile: "eval",
            tabId: 7,
            grant: GRANT,
            grantIssuer: REMOTE_INFO.hostName,
            grantIssuerPublicKey: REMOTE_INFO.grantPublicKey,
          },
        };
      return {
        ok: true,
        action: message.action,
        result: {
          version: 1,
          ok: true,
          operation: "site-carryover",
          outcome: "verified-signed-in",
          binding: BINDING,
          summary: SUMMARY,
          observed: { signedIn: true, account: "@acct", evidence: ["account text observed"] },
          verifiedAccount: "@acct",
          requestResolved: true,
        },
      };
    },
  });
  t.after(() => remote.close());
  await addRemote({ name: "box", url: remote.url, token: SECRET_TOKEN }, dataDir);
  const sent = [];
  const server = await startMcpServer({ surface: "full" }, (message) => sent.push(message));
  t.after(() => server.close());
  return { sent, server, secret: SECRET_TOKEN };
}

test("MCP graft_remote_carryover returns the redacted structured receipt", async (t) => {
  const { sent, server, secret } = await mcpCarryoverFixture(t);
  await server.receive(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "graft_remote_carryover",
        arguments: {
          remote: "box",
          requestId: REQUEST_ID,
          site: "x.com",
          account: "@acct",
          profile: "mac-profile",
        },
      },
    },
    (message) => sent.push(message),
  );
  for (let i = 0; i < 300 && !sent.some((message) => message.id === 1); i++)
    await new Promise((done) => setTimeout(done, 10));
  const reply = sent.find((message) => message.id === 1);
  assert.equal(reply.error, undefined);
  const parsed = JSON.parse(reply.result.content[0].text);
  assert.equal(parsed.outcome, "verified-signed-in");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verifiedAccount, "@acct");
  const wire = JSON.stringify(sent);
  assert.equal(wire.includes(secret), false);
  assert.equal(wire.includes("ciphertext-only"), false);
  assert.equal(wire.includes("envelope"), false);
});

test("source account mismatch error is surfaced redacted through the CLI/MCP path", async () => {
  const local = fakeClient(
    happyHandlers(
      {
        export: () => ({
          ok: false,
          error:
            "CARRYOVER_SOURCE_ACCOUNT_MISMATCH: Currently active on source Chrome: @exomoon0. Switch to @acct in Chrome first, then click Approve.",
        }),
      },
      LOCAL_INFO,
    ),
  );
  const remote = fakeClient(happyHandlers({}, REMOTE_INFO));
  await assert.rejects(
    () => runRemoteCarryover(runInput(local, remote)),
    (error) => {
      assert.match(error.message, /CARRYOVER_SOURCE_ACCOUNT_MISMATCH/);
      assert.match(error.message, /Currently active on source Chrome: @exomoon0/);
      assert.match(error.message, /Switch to @acct in Chrome first, then click Approve/);
      return true;
    },
  );
  assert.deepEqual(
    remote.calls.map((call) => call.action),
    ["info", "prepare"],
  );
});

test("explicit sourceTabId targets source export while tabId stays the destination tab", async () => {
  const local = fakeClient(happyHandlers({}, LOCAL_INFO));
  const remote = fakeClient(happyHandlers({}, REMOTE_INFO));
  const receipt = await runRemoteCarryover(runInput(local, remote, { sourceTabId: 11, tabId: 7 }));
  assert.equal(receipt.outcome, "verified-signed-in");
  assert.equal(local.calls.find((call) => call.action === "export").tabId, 11);
  assert.equal(remote.calls.find((call) => call.action === "import").tabId, 7);
});

test("MCP remote carryover schema makes profile optional while documenting auto-pick", () => {
  assert.deepEqual(GRAFT_REMOTE_CARRYOVER_TOOL.inputSchema.required, [
    "remote",
    "requestId",
    "site",
    "account",
  ]);
  assert.match(GRAFT_REMOTE_CARRYOVER_TOOL.description, /profile is optional when exactly one/);
});

test("local carryover profile is auto-picked only when exactly one local Chrome profile is connected", async () => {
  assert.equal(
    await resolveLocalCarryoverProfile(undefined, async () => ({
      browsers: [{ clientInstanceId: "only-id", name: "eval" }],
    })),
    "eval",
  );
  assert.equal(
    await resolveLocalCarryoverProfile(undefined, async () => ({
      browsers: [{ clientInstanceId: "only-id" }],
    })),
    "only-id",
  );
  await assert.rejects(
    () => resolveLocalCarryoverProfile(undefined, async () => ({ browsers: [] })),
    /CARRYOVER_PROFILE_REQUIRED: no local Chrome profile is connected/,
  );
  await assert.rejects(
    () =>
      resolveLocalCarryoverProfile(undefined, async () => ({
        browsers: [
          { clientInstanceId: "a", name: "work" },
          { clientInstanceId: "b", name: "home" },
        ],
      })),
    /CARRYOVER_PROFILE_REQUIRED: 2 local Chrome profiles are connected \(work, home\); pass --profile <profile>/,
  );
  assert.equal(
    await resolveLocalCarryoverProfile("explicit", async () => {
      throw new Error("should not list when --profile is given");
    }),
    "explicit",
  );
});

test("the shipped Graft skill documents carryover without the removed --approve flag", async () => {
  const skill = await readFile(new URL("../../../skills/graft/SKILL.md", import.meta.url), "utf8");
  assert.equal(skill.includes("--approve"), false);
  assert.match(
    skill,
    /graft remote carryover <name> --request <id> --site <site> --account <account>/,
  );
  assert.match(skill, /browser\.handoff\(\{kind:\s*"auth", site, account\}\)/);
});
