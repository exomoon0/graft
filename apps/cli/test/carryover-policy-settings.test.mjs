// carryoverPolicy ask|allow|off and comma-separated exclusions align with scoped carryover:
// ask requires a human /approvals grant, allow mints a server grant for non-excluded sites,
// off refuses, and exclusions/protected sensitive hosts fail closed under every policy.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runRemoteCarryover } from "../dist/remote-carryover.js";
import {
  carryoverPolicyPath,
  writeCarryoverPolicyDocument,
} from "../dist/remote-carryover-policy.js";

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

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-carryover-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeClient(info = REMOTE_INFO, options = {}) {
  const calls = [];
  return {
    calls,
    client: {
      async carryover(body) {
        calls.push(body);
        if (body.action === "info") return { ok: true, result: info };
        if (body.action === "prepare") {
          if (options.prepareError) return { ok: false, error: options.prepareError };
          return {
            ok: true,
            result: {
              sessionId: "session-1",
              publicKey: PUBLIC_KEY,
              binding: BINDING,
              expiresAt: 1_800_000_060_000,
              targetHost: REMOTE_INFO.hostName,
              profile: "eval",
              tabId: 7,
              grant: GRANT,
              grantIssuer: REMOTE_INFO.hostName,
              grantIssuerPublicKey: REMOTE_INFO.grantPublicKey,
            },
          };
        }
        if (body.action === "export")
          return {
            ok: true,
            result: {
              publicKey: ENVELOPE.publicKey,
              envelope: ENVELOPE,
              binding: BINDING,
              summary: { ...SUMMARY, skippedCookies: 1 },
            },
          };
        return {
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
        };
      },
    },
  };
}

function input(dir, local, remote, overrides = {}) {
  return {
    local: local.client,
    remote: remote.client,
    remoteName: "box",
    requestId: REQUEST_ID,
    site: "x.com",
    account: "@acct",
    profile: "mac-profile",
    dataDir: dir,
    ...overrides,
  };
}

test("ask is the default and surfaces the destination /approvals requirement before export", async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(await writeCarryoverPolicyDocument({}, dir), {
    policy: "ask",
    excludedSites: [],
  });
  const local = fakeClient(LOCAL_INFO);
  const remote = fakeClient(REMOTE_INFO, {
    prepareError:
      "CARRYOVER_APPROVAL_REQUIRED: human approval is required in /approvals for this exact carryover scope",
  });
  await assert.rejects(
    () => runRemoteCarryover(input(dir, local, remote)),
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

test("allow mints a server grant that travels through export and import without caller booleans", async (t) => {
  const dir = await tempDir(t);
  await writeCarryoverPolicyDocument({ policy: "allow" }, dir);
  const local = fakeClient(LOCAL_INFO);
  const remote = fakeClient(REMOTE_INFO);
  const receipt = await runRemoteCarryover(input(dir, local, remote));
  assert.equal(receipt.outcome, "verified-signed-in");
  for (const call of [...local.calls, ...remote.calls]) {
    assert.equal("approve" in call, false);
    assert.equal("approved" in call, false);
  }
  assert.equal(local.calls.find((call) => call.action === "export").grant, GRANT);
  assert.equal(remote.calls.find((call) => call.action === "import").grant, GRANT);
  assert.equal(remote.calls.find((call) => call.action === "prepare").sourceHost, "mac-host");
});

test("off refuses carryover before any daemon call", async (t) => {
  const dir = await tempDir(t);
  await writeCarryoverPolicyDocument({ policy: "off" }, dir);
  const local = fakeClient();
  const remote = fakeClient();
  await assert.rejects(
    () => runRemoteCarryover(input(dir, local, remote)),
    /UNSUPPORTED_CARRYOVER/,
  );
  assert.equal(local.calls.length, 0);
  assert.equal(remote.calls.length, 0);
});

test("exclusions and protected sensitive sites fail closed even when policy is allow", async (t) => {
  const dir = await tempDir(t);
  await writeCarryoverPolicyDocument(
    { policy: "allow", excludedSites: ["*.bank.example", "payments.example"] },
    dir,
  );
  for (const site of [
    "login.bank.example",
    "payments.example",
    "chase.com",
    "paypal.com",
    "1password.com",
  ]) {
    const local = fakeClient();
    const remote = fakeClient();
    await assert.rejects(
      () => runRemoteCarryover(input(dir, local, remote, { site })),
      /SITE_EXCLUDED/,
      site,
    );
    assert.equal(local.calls.length, 0, site);
    assert.equal(remote.calls.length, 0, site);
  }
});

test("a malformed carryover policy fails closed instead of skipping exclusions", async (t) => {
  const dir = await tempDir(t);
  await writeFile(
    carryoverPolicyPath(dir),
    JSON.stringify({ version: 1, scopes: [], policy: "always" }),
    { mode: 0o600 },
  );
  const local = fakeClient();
  const remote = fakeClient();
  await assert.rejects(
    () => runRemoteCarryover(input(dir, local, remote)),
    /CARRYOVER_POLICY_INVALID/,
  );
  assert.equal(local.calls.length, 0);
});
