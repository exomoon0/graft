// Daemon-owned settings: domain pacing applied to BrowserControlService and persisted at mode
// 0600, carryover policy/exclusions in the shared 0600 policy file, validation, and policy
// enforcement (off refuses, allow keeps exclusions/protected hosts fail-closed).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleSettings } from "../dist/core-support.js";
import { DomainPacer } from "../dist/domain-pacing.js";
import {
  daemonSettingsPath,
  readDaemonSettingsFile,
  writeDaemonSettingsFile,
} from "../dist/daemon-settings.js";
import {
  assertCarryoverPolicyAllows,
  daemonCarryoverPolicyPath,
  readDaemonCarryoverPolicy,
  writeDaemonCarryoverPolicy,
} from "../dist/carryover-policy.js";
import { CarryoverError } from "../dist/carryover-errors.js";
import { buildCarryoverScope } from "../dist/site-carryover-scope.js";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-daemon-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBrowser() {
  return {
    pace: 250,
    executorSockets: () => [],
    setDomainPaceMs(ms) {
      this.pace = ms;
      return ms;
    },
    domainPaceMs() {
      return this.pace;
    },
  };
}

function fakeSocket() {
  const messages = [];
  return {
    messages,
    readyState: 1,
    send(text) {
      messages.push(JSON.parse(text));
    },
  };
}

async function waitReply(socket, requestId) {
  for (let i = 0; i < 400; i++) {
    const found = socket.messages.find((message) => message.requestId === requestId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`no reply for ${requestId}`);
}

test("daemon settings default to 250ms pacing and ask carryover policy", async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(await readDaemonSettingsFile(dir), { domainPaceMs: 250 });
  const policy = await readDaemonCarryoverPolicy(dir);
  assert.equal(policy.policy, "ask");
  assert.deepEqual(policy.excludedSites, []);
});

test("handleSettings applies domainPaceMs, persists it and returns all daemon settings", async (t) => {
  const dir = await tempDir(t);
  const browser = fakeBrowser();
  const socket = fakeSocket();
  const requestId = "11111111-1111-4111-8111-111111111111";
  const handled = handleSettings(
    socket,
    {
      kind: "core.settings",
      requestId,
      daemon: {
        domainPaceMs: 750,
        carryoverPolicy: "allow",
        carryoverExcludeSites: ["*.bank.example", "payments.example"],
      },
    },
    browser,
    dir,
  );
  assert.equal(handled, true);
  const reply = await waitReply(socket, requestId);
  assert.equal(reply.kind, "core.settings.result");
  assert.deepEqual(reply.daemon, {
    carryoverPolicy: "allow",
    carryoverExcludeSites: ["bank.example", "payments.example"],
    domainPaceMs: 750,
  });
  assert.deepEqual(reply.browsers, []);
  assert.equal(browser.domainPaceMs(), 750);
  const path = daemonSettingsPath(dir);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    version: 1,
    domainPaceMs: 750,
  });
  assert.deepEqual(await readDaemonSettingsFile(dir), { domainPaceMs: 750 });
});

test("daemon settings read back persisted pacing and policy after restart", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonSettingsFile(dir, { domainPaceMs: 1250 });
  const browser = fakeBrowser();
  browser.setDomainPaceMs((await readDaemonSettingsFile(dir)).domainPaceMs);
  const socket = fakeSocket();
  const requestId = "22222222-2222-4222-8222-222222222222";
  assert.equal(handleSettings(socket, { kind: "core.settings", requestId }, browser, dir), true);
  const reply = await waitReply(socket, requestId);
  assert.equal(reply.daemon.domainPaceMs, 1250);
  assert.equal(browser.domainPaceMs(), 1250);
  assert.deepEqual(await readDaemonCarryoverPolicy(dir), {
    scopes: [],
    excludedSites: [],
    policy: "ask",
  });
});

test("policy updates preserve declarations and enforce 0600", async (t) => {
  const dir = await tempDir(t);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    daemonCarryoverPolicyPath(dir),
    JSON.stringify({
      version: 1,
      scopes: [
        { site: "x.com", account: "@acct", mode: "web-session", host: "box", profile: "eval" },
      ],
      excludedSites: ["google.com"],
    }),
    { mode: 0o600 },
  );
  const updated = await writeDaemonCarryoverPolicy(dir, {
    policy: "off",
    excludedSites: ["mail.example"],
  });
  assert.equal(updated.policy, "off");
  assert.deepEqual(updated.excludedSites, ["mail.example"]);
  const stored = JSON.parse(await readFile(daemonCarryoverPolicyPath(dir), "utf8"));
  assert.equal(stored.scopes.length, 1);
  assert.equal(stored.policy, "off");
  assert.deepEqual(stored.excludedSites, ["mail.example"]);
  assert.equal((await stat(daemonCarryoverPolicyPath(dir))).mode & 0o777, 0o600);
  const reread = await readDaemonCarryoverPolicy(dir);
  assert.equal(reread.policy, "off");
  assert.deepEqual(reread.excludedSites, ["mail.example"]);
});

test("invalid daemon settings are rejected by the request schema and change nothing", async (t) => {
  const dir = await tempDir(t);
  const browser = fakeBrowser();
  const socket = fakeSocket();
  const invalid = [
    { domainPaceMs: -1 },
    { domainPaceMs: 10_001 },
    { carryoverPolicy: "always" },
    { carryoverExcludeSites: ["bad host"] },
  ];
  for (const daemon of invalid) {
    assert.equal(
      handleSettings(
        socket,
        { kind: "core.settings", requestId: "33333333-3333-4333-8333-333333333333", daemon },
        browser,
        dir,
      ),
      false,
    );
  }
  assert.equal(socket.messages.length, 0);
  assert.equal(browser.domainPaceMs(), 250);
  assert.deepEqual(await readDaemonSettingsFile(dir), { domainPaceMs: 250 });
  assert.equal((await readDaemonCarryoverPolicy(dir)).policy, "ask");
});

test("carryover policy off refuses; allow keeps exclusions and protected sites fail closed", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "off" });
  const scope = buildCarryoverScope({ site: "x.com", account: "@acct" });
  assert.throws(
    () =>
      assertCarryoverPolicyAllows({
        policy: { scopes: [], excludedSites: [], policy: "off" },
        scope,
        host: "box",
        profile: "eval",
      }),
    (error) => error instanceof CarryoverError && error.code === "UNSUPPORTED_CARRYOVER",
  );
  await writeDaemonCarryoverPolicy(dir, { policy: "allow", excludedSites: ["excluded.example"] });
  const allow = await readDaemonCarryoverPolicy(dir);
  assert.equal(allow.policy, "allow");
  assert.doesNotThrow(() =>
    assertCarryoverPolicyAllows({ policy: allow, scope, host: "box", profile: "eval" }),
  );
  const excludedScope = buildCarryoverScope({
    site: "excluded.example",
    account: "@acct",
  });
  assert.throws(
    () =>
      assertCarryoverPolicyAllows({
        policy: allow,
        scope: excludedScope,
        host: "box",
        profile: "eval",
      }),
    (error) => error instanceof CarryoverError && error.code === "SITE_EXCLUDED",
  );
  for (const protectedSite of ["chase.com", "paypal.com", "1password.com", "mybank.example"]) {
    assert.throws(
      () => buildCarryoverScope({ site: protectedSite, account: "@acct" }),
      (error) => error instanceof CarryoverError && error.code === "SITE_EXCLUDED",
      protectedSite,
    );
  }
});

test("domainPaceMs changes actual reservations, survives restart and restores through settings", async (t) => {
  const dir = await tempDir(t);
  let now = 1_000;
  async function startup() {
    const saved = await readDaemonSettingsFile(dir);
    const pacer = new DomainPacer(saved.domainPaceMs, () => now);
    return {
      pacer,
      executorSockets: () => [],
      setDomainPaceMs: (ms) => pacer.setPaceMs(ms),
      domainPaceMs: () => pacer.pace,
    };
  }

  async function readWrite(browser, domainPaceMs) {
    const socket = fakeSocket();
    const requestId = randomUUID();
    assert.equal(
      handleSettings(
        socket,
        {
          kind: "core.settings",
          requestId,
          ...(domainPaceMs === undefined ? {} : { daemon: { domainPaceMs } }),
        },
        browser,
        dir,
      ),
      true,
    );
    return (await waitReply(socket, requestId)).daemon.domainPaceMs;
  }

  function assertPace(browser, expected, host) {
    assert.equal(browser.pacer.reserve(host, "a"), 0);
    now += 20;
    assert.equal(browser.pacer.reserve(host, "b"), expected - 20);
    assert.equal(browser.pacer.reserve(host, "b"), 0, "one caller is not throttled against itself");
    assert.equal(browser.pacer.reserve("unrelated.example", "c"), 0);
  }

  const first = await startup();
  const original = await readWrite(first);
  assert.equal(original, 250);
  assertPace(first, original, "original.example");
  assert.equal(await readWrite(first, 750), 750);
  assertPace(first, 750, "changed.example");

  const restarted = await startup();
  assert.equal(await readWrite(restarted), 750);
  assertPace(restarted, 750, "restarted.example");
  assert.equal(await readWrite(restarted, original), original);
  assertPace(restarted, original, "restored.example");

  const restored = await startup();
  assert.equal(await readWrite(restored), original);
  assertPace(restored, original, "restored-restart.example");
});
