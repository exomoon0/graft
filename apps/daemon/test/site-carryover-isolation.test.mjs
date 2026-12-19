// Scoped site carryover isolation and fallback regressions: multi-account fail-closed (J30),
// truthful verification with HTTPS /handoff fallback (J31), and atomic cancel/expiry/revoke
// fencing (J32). Fake runtime/CDP only; no Chrome or live secrets.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { performApprovalAction } from "../dist/approvals.js";
import { CarryoverError } from "../dist/carryover-errors.js";
import { clearPreparedCarryoverSessions } from "../dist/core-carryover.js";
import { writeDaemonCarryoverPolicy } from "../dist/carryover-policy.js";
import {
  destinationIsolationVerified,
  destinationSwitcherArtifacts,
  destinationSwitcherStorageArtifacts,
  planSingleAccountExtraction,
} from "../dist/site-carryover-isolation.js";
import { createCarryoverRuntime } from "../dist/site-carryover-runtime.js";
import { buildCarryoverScope } from "../dist/site-carryover-scope.js";
import {
  NOW,
  REQUEST_ID,
  SECRET_COOKIE,
  SECRET_LOCAL,
  SECRET_SESSION,
  approveCarryover,
  authEntry,
  callCarryover,
  exportBody,
  fakeRuntime,
  fixtureBundle,
  importBody,
  prepareAllowed,
  prepareBody,
  tempDir,
  waitingFor,
} from "./site-carryover-helpers.mjs";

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
    const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
    const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
    assert.equal(exported.ok, true, exported.error);
    const imported = await callCarryover(
      dir,
      runtime,
      waiting.waiting,
      importBody(prepared, exported),
    );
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

test("J30: inseparable multi-account switcher artifacts fail closed with zero transfer", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const bundle = fixtureBundle();
  bundle.cookies.push({
    name: "prefs",
    value: "@alice|@bob",
    domain: ".x.com",
    path: "/",
    secure: true,
  });
  const { runtime, calls } = fakeRuntime({ bundle });
  const waiting = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
  const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
  assert.equal(exported.ok, false);
  assert.match(exported.error, /CARRYOVER_ISOLATION_UNVERIFIED/);
  assert.match(exported.error, /separate Chrome profile/);
  assert.match(exported.error, /\/handoff/);
  assert.equal(exported.result, undefined);
  assert.equal(calls.import.length, 0);
});

test("J30: separable X auth_multi switcher is stripped and destination verifies only the requested account", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const bundle = fixtureBundle();
  bundle.cookies.push(
    {
      name: "auth_multi",
      value: JSON.stringify({ accounts: ["@acct", "@sibling"] }),
      domain: ".x.com",
      path: "/",
      secure: true,
      httpOnly: true,
    },
    {
      name: "ct0",
      value: "csrf-token",
      domain: ".x.com",
      path: "/",
      secure: true,
    },
  );
  const scope = buildCarryoverScope({ site: "x.com", account: "@acct" });
  const plan = planSingleAccountExtraction(bundle, scope, "@acct");
  assert.equal(plan.mode, "stripped-switcher");
  assert.deepEqual(plan.strippedArtifacts, ["auth_multi"]);
  assert.deepEqual(plan.siblingAccounts, ["@sibling"]);
  assert.equal(
    plan.bundle.cookies.some((cookie) => cookie.name === "auth_multi"),
    false,
  );
  assert.equal(
    plan.bundle.cookies.some((cookie) => cookie.name === "auth_token"),
    true,
  );

  const { runtime } = fakeRuntime({ bundle });
  const waiting = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
  const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);
  assert.equal(exported.result.envelope.meta.cookies, 3);
  assert.equal(exported.result.summary.skippedCookies >= 1, true);
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "verified-signed-in");
  assert.equal(imported.result.verifiedAccount, "@acct");
});

test("J30: destination sibling reachability or switcher artifacts fall back to isolation-unverified", async (t) => {
  for (const observed of [
    {
      signedIn: true,
      account: "@acct",
      accounts: ["@acct", "@sibling"],
      document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
      evidence: ["account text observed"],
    },
    {
      signedIn: true,
      account: "@acct",
      document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
      evidence: ["isolation-unverified: multi-account switcher artifacts present (auth_multi)"],
    },
  ]) {
    const dir = await tempDir(t, "graft-carryover-isolation-");
    await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
    clearPreparedCarryoverSessions(dir);
    t.after(() => clearPreparedCarryoverSessions(dir));
    const { runtime } = fakeRuntime({ observed });
    const waiting = waitingFor(authEntry());
    const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
    const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
    const imported = await callCarryover(
      dir,
      runtime,
      waiting.waiting,
      importBody(prepared, exported),
    );
    assert.equal(imported.ok, true, imported.error);
    assert.equal(imported.result.outcome, "fallback");
    assert.equal(imported.result.fallback.reason, "isolation-unverified");
    assert.match(imported.result.fallback.url, /^https:\/\/box\.tailnet\.ts\.net\/handoff\//);
    assert.deepEqual(waiting.resolved, []);
  }
});

test("F2/J30: a source account change after approval blocks export with zero transfer; unknown or failing observation fails closed", async (t) => {
  for (const [label, observeSource] of [
    ["mismatch", async () => ({ signedIn: true, account: "@other" })],
    ["unknown", async () => ({ signedIn: "unknown" })],
    ["no-observation", async () => undefined],
    ["observer-error", async () => Promise.reject(new Error("source probe failed"))],
  ]) {
    const dir = await tempDir(t, `graft-carryover-source-${label}-`);
    await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
    clearPreparedCarryoverSessions(dir);
    t.after(() => clearPreparedCarryoverSessions(dir));
    const { runtime, calls } = fakeRuntime();
    const waiting = waitingFor(authEntry());
    const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
    const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared), {
      observeSource,
    });
    assert.equal(exported.ok, false, label);
    assert.match(exported.error, /CARRYOVER_SOURCE_ACCOUNT_MISMATCH/, label);
    assert.equal(calls.export.length, 0, `${label}: zero state leaves the source profile`);
    assert.equal(calls.import.length, 0, label);
    assert.deepEqual(waiting.resolved, [], `${label}: the request stays waiting`);
  }
});

test("F2/J30: a daemon restart forgets prepared carryover sessions so import fails closed", async (t) => {
  const dir = await tempDir(t, "graft-carryover-restart-");
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
  const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);
  // A real daemon restart loses the in-memory prepared session (the key never persists).
  clearPreparedCarryoverSessions(dir);
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
  );
  assert.equal(imported.ok, false);
  assert.match(imported.error, /CARRYOVER_SESSION_UNKNOWN/);
  assert.equal(calls.import.length, 0, "a restart never imports an old envelope");
  assert.deepEqual(waiting.resolved, []);
});

test("F2/J30: a reachable sibling account on the destination fails isolation and keeps the request waiting", async (t) => {
  const dir = await tempDir(t, "graft-carryover-sibling-");
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const entry = authEntry({ expected: { origin: "https://x.com", account: "@b" } });
  const { runtime, calls } = fakeRuntime({
    observed: {
      signedIn: true,
      account: "@b",
      accounts: ["@b", "@a"],
      document: { tabId: 7, navigationEpoch: "reload-2", url: "https://x.com/settings" },
      evidence: ["account text observed"],
    },
  });
  const waiting = waitingFor(entry);
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting, { account: "@b" });
  const exported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    exportBody(prepared, { account: "@b" }),
  );
  assert.equal(exported.ok, true, exported.error);
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "fallback");
  assert.equal(imported.result.fallback.reason, "isolation-unverified");
  assert.deepEqual(waiting.resolved, [], "a reachable sibling never resumes the request");
  assert.equal(calls.import.length, 1);
});

test("F2/J30: separable switcher extraction strips only the known artifact and artifact helpers flag opaque values", () => {
  const scope = buildCarryoverScope({ site: "x.com", account: "@b" });
  const switcherBundle = fixtureBundle();
  switcherBundle.cookies.push(
    {
      name: "auth_multi",
      value: JSON.stringify(["@a", "@b"]),
      domain: ".x.com",
      path: "/",
      secure: true,
    },
    { name: "ct0", value: "csrf", domain: ".x.com", path: "/", secure: true },
  );
  const plan = planSingleAccountExtraction(switcherBundle, scope, "@b");
  assert.equal(plan.mode, "stripped-switcher");
  assert.equal(
    plan.bundle.cookies.some((cookie) => cookie.name === "auth_multi"),
    false,
  );
  const destinationOnlyB = {
    signedIn: true,
    account: "@b",
    accounts: ["@b"],
    document: { tabId: 7, navigationEpoch: "reload-1", url: "https://x.com/settings" },
    evidence: ["account text observed"],
  };
  assert.equal(destinationIsolationVerified(destinationOnlyB, "@b").ok, true);
  assert.equal(
    destinationIsolationVerified({ ...destinationOnlyB, accounts: ["@a", "@b"] }, "@b").ok,
    false,
  );
  assert.equal(
    destinationSwitcherArtifacts([
      { name: "auth_multi", value: "opaque", domain: ".x.com", path: "/" },
    ]).length > 0,
    true,
  );
  assert.equal(
    destinationSwitcherStorageArtifacts([
      {
        origin: "https://x.com",
        localStorage: { account_switcher: "a,b" },
        sessionStorage: {},
      },
    ]).length > 0,
    true,
  );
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
        expiresAt: NOW,
        requestPath: `/remote-view/requests/${input.requestId}`,
      };
    },
  };
  const waiting = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
  const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "fallback");
  assert.equal(imported.result.ok, false);
  assert.equal(imported.result.fallback.reason, "cookies-rejected");
  assert.match(imported.result.fallback.url, /handoff\/fallback-1$/);
  assert.deepEqual(waiting.resolved, []);
  assert.equal(calls.fallback.length, 1);
});

test("J31: runtime live hand-off reports only a reachable HTTPS /handoff URL", async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
  let url = "https://box.tailnet.ts.net/handoff/live-1";
  const stopped = [];
  const started = [];
  const fakeBrowser = {
    connectedBrowsers: () => [{ clientInstanceId: "profile-1", urls: ["https://x.com/login"] }],
    pinChat() {},
    browserOf: () => "profile-1",
    remoteViewLink: () => ({
      remoteViewTabs: () => [{ tabId: 7, browser: "profile-1", url: "https://x.com/login" }],
    }),
    tabHandoffs: () => ({
      gate: { isPaused: () => false },
      start: async (options) => {
        started.push(options);
        return { id: "h1", url, expiresAt: NOW + 60_000 };
      },
      stop: (id) => stopped.push(id),
    }),
  };
  const runtime = createCarryoverRuntime(fakeBrowser, dir);
  const good = await runtime.fallbackLiveHandoff({
    profile: "eval",
    tabId: 7,
    requestId: REQUEST_ID,
    reason: "dbsc",
    account: "@acct",
  });
  assert.equal(good.url, "https://box.tailnet.ts.net/handoff/live-1");
  assert.equal(good.handoffId, "h1");
  assert.deepEqual(started[0].request, {
    id: REQUEST_ID,
    kind: "auth",
    expectedAccount: "@acct",
  });
  url = "http://box.tailnet.ts.net/handoff/live-2";
  const insecure = await runtime.fallbackLiveHandoff({
    profile: "eval",
    tabId: 7,
    requestId: REQUEST_ID,
    reason: "dbsc",
  });
  assert.equal(insecure.url, undefined);
  assert.match(insecure.detail, /HTTPS hand-off/);
  assert.deepEqual(stopped, ["h1"]);
});

test("J32: cancelling a prepared request prevents every import", async (t) => {
  const dir = await tempDir(t);
  t.after(() => clearPreparedCarryoverSessions(dir));
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting);
  const exported = await callCarryover(
    dir,
    runtime,
    waiting,
    exportBody(prepared, { sourceProfile: "mac-profile" }),
  );
  assert.equal(exported.ok, true, exported.error);
  waiting.resolve(REQUEST_ID, "cancelled");
  const result = await callCarryover(dir, runtime, waiting, importBody(prepared, exported));
  assert.equal(result.ok, false);
  assert.match(result.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  assert.equal(calls.import.length, 0);
});

test("J32: cancellation during import aborts before resolving the request", async (t) => {
  const dir = await tempDir(t);
  t.after(() => clearPreparedCarryoverSessions(dir));
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  const base = fakeRuntime();
  const { waiting, resolved } = waitingFor(authEntry());
  let importCalls = 0;
  const runtime = {
    ...base.runtime,
    async importScoped(input) {
      importCalls += 1;
      waiting.resolve(REQUEST_ID, "cancelled");
      input.revalidate?.();
      return await base.runtime.importScoped(input);
    },
  };
  const prepared = await prepareAllowed(dir, runtime, waiting);
  const exported = await callCarryover(dir, runtime, waiting, exportBody(prepared));
  const result = await callCarryover(dir, runtime, waiting, importBody(prepared, exported));
  assert.equal(result.ok, false);
  assert.match(result.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  assert.equal(importCalls, 1);
  assert.deepEqual(resolved, [[REQUEST_ID, "cancelled"]]);
});

test("J32: deny through /approvals revokes carryover authority and prepared imports", async (t) => {
  const dir = await tempDir(t);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  await callCarryover(dir, runtime, waiting, prepareBody());
  await approveCarryover(dir, waiting, { human: true });
  const prepared = await callCarryover(dir, runtime, waiting, prepareBody());
  assert.equal(prepared.ok, true, prepared.error);
  const exported = await callCarryover(dir, runtime, waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);
  const denied = await performApprovalAction(
    { waiting, directory: dir, hostName: "box-host", now: () => NOW },
    REQUEST_ID,
    "deny",
    NOW,
  );
  assert.equal(denied.resolved, true);
  const result = await callCarryover(dir, runtime, waiting, importBody(prepared, exported));
  assert.equal(result.ok, false);
  assert.match(result.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  assert.equal(calls.import.length, 0);
});

test("J32: expired grant or prepared session never exports or imports", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  let now = NOW;
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  const prepared = await callCarryover(dir, runtime, waiting, prepareBody(), {
    now: () => now,
  });
  assert.equal(prepared.ok, true, prepared.error);
  now = NOW + 121_000;
  const expiredExport = await callCarryover(dir, runtime, waiting, exportBody(prepared), {
    now: () => now,
  });
  assert.equal(expiredExport.ok, false);
  assert.match(expiredExport.error, /CARRYOVER_GRANT_EXPIRED/);
  assert.equal(calls.export.length, 0);

  now = NOW;
  const fresh = await callCarryover(dir, runtime, waiting, prepareBody(), {
    now: () => now,
  });
  assert.equal(fresh.ok, true, fresh.error);
  const exported = await callCarryover(dir, runtime, waiting, exportBody(fresh), {
    now: () => now,
  });
  assert.equal(exported.ok, true, exported.error);
  now = NOW + 61_000;
  const expiredImport = await callCarryover(dir, runtime, waiting, importBody(fresh, exported), {
    now: () => now,
  });
  assert.equal(expiredImport.ok, false);
  assert.match(expiredImport.error, /CARRYOVER_SESSION_EXPIRED/);
  assert.equal(calls.import.length, 0);
});
