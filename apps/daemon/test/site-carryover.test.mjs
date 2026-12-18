// Scoped site carryover approval gating, exclusions/policy, explicit approval every step,
// encrypted round-trip with zero plaintext leakage, truthful verification and automatic Layer 2
// live hand-off fallback. Fake runtime/CDP only; no Chrome, no live credentials.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { assertEphemeralPublicKey } from "../dist/carryover-envelope.js";
import { CarryoverError } from "../dist/carryover-errors.js";
import { clearPreparedCarryoverSessions } from "../dist/core-carryover.js";
import { observeExactDocument } from "../dist/site-account-observer.js";
import { writeDaemonCarryoverPolicy } from "../dist/carryover-policy.js";
import {
  SECRET_COOKIE,
  SECRET_LOCAL,
  SECRET_SESSION,
  REQUEST_ID,
  authEntry,
  callCarryover,
  fakeRuntime,
  prepareBody,
  tempDir,
  waitingFor,
} from "./site-carryover-helpers.mjs";

test("login text cannot verify an account and a new navigation epoch invalidates the read", async () => {
  let frameReads = 0;
  const command = async (method) => {
    if (method === "Runtime.evaluate")
      return {
        result: {
          value: {
            url: "https://x.com/login",
            hasLoginForm: true,
            text: "Sign in with username @bob",
            account: "@bob",
          },
        },
      };
    return {
      frameTree: {
        frame: { id: "main", loaderId: String(frameReads), url: "https://x.com/login" },
      },
    };
  };
  assert.equal((await observeExactDocument(7, command)).signedIn, false);
  assert.equal((await observeExactDocument(7, command)).account, undefined);
  const racing = (method) => {
    if (method === "Page.getFrameTree") frameReads++;
    return command(method);
  };
  assert.equal(await observeExactDocument(7, racing), undefined);
});

test("ask refuses a caller approval flag before touching browser state", async (t) => {
  const dir = await tempDir(t);
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const denied = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(denied.ok, false);
  assert.match(denied.error, /CARRYOVER_APPROVAL_REQUIRED/);
  assert.deepEqual(calls, { export: [], import: [], fallback: [] });
});

test("approval gating: prepare/export/import each require explicit approval and a waiting auth request", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const noApprove = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ approve: false }),
  );
  assert.equal(noApprove.ok, false);
  assert.match(noApprove.error, /CARRYOVER_APPROVAL_REQUIRED/);
  const missing = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ approvalId: "wunknown123456789012" }),
  );
  assert.equal(missing.ok, false);
  assert.match(missing.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  const wrongAccount = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ account: "@other" }),
  );
  assert.equal(wrongAccount.ok, false);
  assert.match(wrongAccount.error, /CARRYOVER_SCOPE_MISMATCH/);
  const wrongSite = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ site: "example.com" }),
  );
  assert.equal(wrongSite.ok, false);
  assert.match(wrongSite.error, /CARRYOVER_SCOPE_MISMATCH/);
  const wrongKind = waitingFor(authEntry({ kind: "handoff" }));
  const kindReply = await callCarryover(dir, runtime, wrongKind.waiting, prepareBody());
  assert.equal(kindReply.ok, false);
  assert.match(kindReply.error, /CARRYOVER_SCOPE_MISMATCH/);
});

test("exclusion list and declared unsupported/delegated modes fail closed", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const policyPath = join(dir, "remote-carryover.json");
  await writeFile(
    policyPath,
    JSON.stringify({ version: 1, scopes: [], excludedSites: ["x.com"] }),
    { mode: 0o600 },
  );
  const excluded = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(excluded.ok, false);
  assert.match(excluded.error, /SITE_EXCLUDED/);
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      scopes: [
        { site: "x.com", account: "@acct", mode: "unsupported", host: "box", profile: "eval" },
      ],
    }),
    { mode: 0o600 },
  );
  const unsupported = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /UNSUPPORTED_CARRYOVER/);
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      scopes: [
        { site: "x.com", account: "@acct", mode: "delegated-auth", host: "box", profile: "eval" },
      ],
    }),
    { mode: 0o600 },
  );
  const delegated = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(delegated.ok, false);
  assert.match(delegated.error, /UNSUPPORTED_CARRYOVER/);
});

test("happy path prepare -> export -> import verifies the account and leaks no plaintext", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const prepared = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.result.binding.host, "box-host");
  assert.equal(prepared.result.binding.profile, "eval");
  assert.equal(prepared.result.binding.site, "x.com");
  assert.equal(prepared.result.binding.account, "@acct");
  assert.equal(prepared.result.tabId, 7);
  assert.equal(prepared.result.expiresAt > 1_800_000_000_000, true);
  assertEphemeralPublicKey(prepared.result.publicKey);

  const exportNoApprove = await callCarryover(dir, runtime, waiting.waiting, {
    action: "export",
    approve: false,
    approvalId: REQUEST_ID,
    host: "box",
    site: "x.com",
    account: "@acct",
    sourceProfile: "mac-profile",
    publicKey: prepared.result.publicKey,
    binding: prepared.result.binding,
  });
  assert.equal(exportNoApprove.ok, false);
  assert.match(exportNoApprove.error, /CARRYOVER_APPROVAL_REQUIRED/);

  const exported = await callCarryover(dir, runtime, waiting.waiting, {
    action: "export",
    approve: true,
    approvalId: REQUEST_ID,
    host: "box",
    site: "x.com",
    account: "@acct",
    sourceProfile: "mac-profile",
    publicKey: prepared.result.publicKey,
    binding: prepared.result.binding,
  });
  assert.equal(exported.ok, true, exported.error);
  const exportJson = JSON.stringify(exported);
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION, "sso-value"])
    assert.equal(exportJson.includes(secret), false, `${secret} leaked from export`);
  assert.equal(exported.result.envelope.meta.cookies, 2);
  assert.equal(calls.export[0].profile, "mac-profile");

  const importNoApprove = await callCarryover(dir, runtime, waiting.waiting, {
    action: "import",
    approve: false,
    approvalId: REQUEST_ID,
    host: "box",
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
  });
  assert.equal(importNoApprove.ok, false);
  assert.match(importNoApprove.error, /CARRYOVER_APPROVAL_REQUIRED/);

  const imported = await callCarryover(dir, runtime, waiting.waiting, {
    action: "import",
    approve: true,
    approvalId: REQUEST_ID,
    host: "box",
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
  });
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "verified-signed-in");
  assert.equal(imported.result.verifiedAccount, "@acct");
  assert.equal(imported.result.requestResolved, true);
  assert.deepEqual(waiting.resolved, [[REQUEST_ID, "done"]]);
  const importJson = JSON.stringify(imported);
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION, "sso-value"])
    assert.equal(importJson.includes(secret), false, `${secret} leaked from receipt`);
  assert.equal(importJson.includes("envelope"), false, "receipt never returns ciphertext either");
  const files = await readdir(dir);
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION])
      assert.equal(text.includes(secret), false, `${secret} reached disk in ${file}`);
  }
  const replay = await callCarryover(dir, runtime, waiting.waiting, {
    action: "import",
    approve: true,
    approvalId: REQUEST_ID,
    host: "box",
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
  });
  assert.equal(replay.ok, false);
  assert.match(replay.error, /CARRYOVER_SESSION_UNKNOWN/);
});

test("DBSC, rejected cookies and 2FA automatically fall back to Layer 2 without silent success", async (t) => {
  for (const scenario of [
    {
      name: "dbsc",
      dbscDetected: true,
      observed: { signedIn: true, account: "@acct" },
      reason: "dbsc",
    },
    {
      name: "two-factor",
      observed: { signedIn: false, challenge: "two-factor", evidence: ["two-factor wording"] },
      reason: "two-factor",
    },
    {
      name: "rejected",
      observed: { signedIn: false, evidence: ["sign-in form observed", "readiness: login"] },
      reason: "cookies-rejected",
    },
    {
      name: "wrong-account",
      observed: {
        signedIn: true,
        account: "@someone-else",
        document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
      },
      reason: "account-mismatch",
    },
  ]) {
    const dir = await tempDir(t, `graft-site-carryover-${scenario.name}-`);
    await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
    clearPreparedCarryoverSessions(dir);
    t.after(() => clearPreparedCarryoverSessions(dir));
    const { runtime, calls } = fakeRuntime({
      observed: scenario.observed,
      dbscDetected: scenario.dbscDetected === true,
    });
    const waiting = waitingFor(authEntry());
    const prepared = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
    const exported = await callCarryover(dir, runtime, waiting.waiting, {
      action: "export",
      approve: true,
      approvalId: REQUEST_ID,
      host: "box",
      site: "x.com",
      account: "@acct",
      sourceProfile: "mac-profile",
      publicKey: prepared.result.publicKey,
      binding: prepared.result.binding,
    });
    const imported = await callCarryover(dir, runtime, waiting.waiting, {
      action: "import",
      approve: true,
      approvalId: REQUEST_ID,
      host: "box",
      sessionId: prepared.result.sessionId,
      envelope: exported.result.envelope,
      binding: prepared.result.binding,
    });
    assert.equal(imported.ok, true, imported.error);
    assert.equal(imported.result.outcome, "fallback", scenario.name);
    assert.equal(imported.result.ok, false);
    assert.equal(imported.result.fallback.kind, "live-handoff");
    assert.equal(imported.result.fallback.reason, scenario.reason);
    assert.match(imported.result.fallback.url, /^https:\/\/box\.tailnet\.ts\.net\/handoff\//);
    assert.deepEqual(waiting.resolved, [], "fallback must not resolve the HumanRequest");
    assert.equal(calls.fallback.length, 1);
    assert.equal(calls.fallback[0].requestId, REQUEST_ID);
    assert.equal(calls.fallback[0].tabId, 7);
    const json = JSON.stringify(imported);
    for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION])
      assert.equal(json.includes(secret), false);
  }
});

test("a destination import failure falls back to live hand-off instead of claiming success", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const base = fakeRuntime();
  const calls = { fallback: [] };
  const runtime = {
    ...base.runtime,
    async importScoped() {
      throw new CarryoverError(
        "CARRYOVER_IMPORT_FAILED",
        "the destination refused the cookie write",
      );
    },
    async fallbackLiveHandoff(input) {
      calls.fallback.push(input);
      return {
        url: "https://box.tailnet.ts.net/handoff/fallback-1",
        handoffId: "fallback-1",
        expiresAt: 1_800_000_000_000,
        requestPath: `/remote-view/requests/${input.requestId}`,
      };
    },
  };
  const waiting = waitingFor(authEntry());
  const prepared = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  const exported = await callCarryover(dir, runtime, waiting.waiting, {
    action: "export",
    approve: true,
    approvalId: REQUEST_ID,
    host: "box",
    site: "x.com",
    account: "@acct",
    sourceProfile: "mac-profile",
    publicKey: prepared.result.publicKey,
    binding: prepared.result.binding,
  });
  const imported = await callCarryover(dir, runtime, waiting.waiting, {
    action: "import",
    approve: true,
    approvalId: REQUEST_ID,
    host: "box",
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
  });
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "fallback");
  assert.equal(imported.result.ok, false);
  assert.equal(imported.result.fallback.reason, "cookies-rejected");
  assert.match(imported.result.fallback.url, /handoff\/fallback-1$/);
  assert.deepEqual(waiting.resolved, []);
  assert.equal(calls.fallback.length, 1);
});

test("cancelling a prepared request prevents every import", async (t) => {
  const dir = await tempDir(t);
  t.after(() => clearPreparedCarryoverSessions(dir));
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  const prepared = await callCarryover(dir, runtime, waiting, prepareBody());
  assert.equal(prepared.ok, true, prepared.error);
  const exported = await callCarryover(dir, runtime, waiting, {
    action: "export",
    approve: true,
    approvalId: REQUEST_ID,
    site: "x.com",
    account: "@acct",
    sourceProfile: "source",
    publicKey: prepared.result.publicKey,
    binding: prepared.result.binding,
  });
  assert.equal(exported.ok, true, exported.error);
  waiting.resolve(REQUEST_ID, "cancelled");
  const result = await callCarryover(dir, runtime, waiting, {
    action: "import",
    approve: true,
    approvalId: REQUEST_ID,
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  assert.equal(calls.import.length, 0);
});
