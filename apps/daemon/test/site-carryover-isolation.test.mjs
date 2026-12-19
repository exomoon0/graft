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
import { evaluateCarryoverOutcome } from "../dist/site-carryover-outcome.js";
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

test("J30: isolated single-account fixture keeps only B reachable across reload, switch and restart", () => {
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
  for (const phase of ["initial", "reload", "switch", "restart"]) {
    const observed = {
      ...destinationOnlyB,
      document: { ...destinationOnlyB.document, navigationEpoch: phase },
    };
    assert.equal(destinationIsolationVerified(observed, "@b").ok, true, phase);
  }
  const siblingReachable = {
    ...destinationOnlyB,
    accounts: ["@a", "@b"],
  };
  assert.equal(destinationIsolationVerified(siblingReachable, "@b").ok, false);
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
  const fakeBrowser = {
    connectedBrowsers: () => [{ clientInstanceId: "profile-1", urls: ["https://x.com/login"] }],
    pinChat() {},
    browserOf: () => "profile-1",
    remoteViewLink: () => ({
      remoteViewTabs: () => [{ tabId: 7, browser: "profile-1", url: "https://x.com/login" }],
    }),
    tabHandoffs: () => ({
      gate: { isPaused: () => false },
      start: async () => ({ id: "h1", url, expiresAt: NOW + 60_000 }),
      stop: (id) => stopped.push(id),
    }),
  };
  const runtime = createCarryoverRuntime(fakeBrowser, dir);
  const good = await runtime.fallbackLiveHandoff({
    profile: "eval",
    tabId: 7,
    requestId: REQUEST_ID,
    reason: "dbsc",
  });
  assert.equal(good.url, "https://box.tailnet.ts.net/handoff/live-1");
  assert.equal(good.handoffId, "h1");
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

function fakeRuntimeBrowser(options = {}) {
  const { reloadCookies = [], reloadAccount, account = "@b", initialCookies = [] } = options;
  let url = "https://x.com/login",
    epoch = 0;
  let accountNow = account;
  let reloads = 0,
    observations = 0;
  let cookies = initialCookies.map((cookie) => ({ ...cookie }));
  const storage = new Map(),
    listeners = new Set(),
    pinned = new Map();
  const target = { clientInstanceId: "profile-1", tabId: 7 };
  const emit = (method, params = {}) => {
    for (const listener of listeners) listener("profile-1", 7, method, params);
  };
  const storageKey = (params) =>
    `${params.storageId?.securityOrigin}:${params.storageId?.isLocalStorage}`;
  const handlers = {
    "Network.enable": () => ({}),
    "DOMStorage.enable": () => ({}),
    "Page.enable": () => ({}),
    "Network.getCookies": () => ({ cookies: cookies.map((c) => ({ ...c })) }),
    "Network.deleteCookies": (params) => {
      cookies = cookies.filter(
        (c) => !(c.name === params.name && c.domain === params.domain && c.path === params.path),
      );
      return {};
    },
    "Network.setCookies": (params) => {
      for (const cookie of params.cookies ?? []) cookies.push({ ...cookie });
      return {};
    },
    "DOMStorage.getDOMStorageItems": (params) => ({
      entries: Object.entries(storage.get(storageKey(params)) ?? {}),
    }),
    "DOMStorage.clear": (params) => {
      storage.set(storageKey(params), {});
      return {};
    },
    "DOMStorage.setDOMStorageItem": (params) => {
      const key = storageKey(params);
      const map = storage.get(key) ?? {};
      map[params.key] = params.value;
      storage.set(key, map);
      return {};
    },
    "Page.navigate": (params) => {
      url = params.url;
      epoch += 1;
      Promise.resolve().then(() => emit("Page.loadEventFired"));
      return {};
    },
    "Page.reload": () => {
      reloads += 1;
      epoch += 1;
      for (const cookie of reloadCookies) cookies.push({ ...cookie });
      if (reloadAccount) accountNow = reloadAccount;
      Promise.resolve().then(() => emit("Page.loadEventFired"));
      return {};
    },
    "Page.getFrameTree": () => ({
      frameTree: { frame: { id: "main", loaderId: String(epoch), url } },
    }),
    "Runtime.evaluate": () => {
      observations += 1;
      return { result: { value: { url, hasLoginForm: false, account: accountNow } } };
    },
  };
  const send = async (method, params = {}) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected CDP method: ${method}`);
    return handler(params);
  };
  const session = {
    send,
    onEvent(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    close() {},
  };
  const link = {
    remoteViewTabs: () => [
      { tabId: 7, browser: "profile-1", url: "https://x.com/settings", title: "", active: true },
    ],
    resolveHandoffTab: async () => ({ target, chatId: "chat-1", title: "" }),
    resolveRemoteViewTab: async () => ({ target, chatId: "chat-1", title: "" }),
    remoteViewChannel: () => ({ command: (_target, method, params) => send(method, params) }),
    cdpSession: () => session,
  };
  const browser = {
    connectedBrowsers: () => [{ clientInstanceId: "profile-1", urls: ["https://x.com/login"] }],
    pinChat: (chatId, id) => pinned.set(chatId, id),
    browserOf: (chatId) => pinned.get(chatId),
    remoteViewLink: () => link,
    tabHandoffs: () => ({ gate: { isPaused: () => false } }),
  };
  return { browser, stats: () => ({ reloads, observations }) };
}

test("J30 runtime: destination import reloads and re-observes only the requested account", async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
  const { browser, stats } = fakeRuntimeBrowser({ account: "@b" });
  const runtime = createCarryoverRuntime(browser, dir);
  const scope = buildCarryoverScope({ site: "x.com", account: "@b" });
  const result = await runtime.importScoped({
    scope,
    profile: "eval",
    tabId: 7,
    bundle: {
      version: 1,
      createdAt: 1,
      origins: [
        {
          origin: "https://x.com",
          localStorage: { authToken: "local-secret" },
          sessionStorage: {},
        },
      ],
      cookies: [
        { name: "auth_token", value: "cookie-secret", domain: ".x.com", path: "/" },
        { name: "ct0", value: "csrf-secret", domain: ".x.com", path: "/" },
      ],
    },
    revalidate: () => {},
  });
  assert.equal(stats().reloads, 1);
  assert.equal(stats().observations >= 2, true);
  assert.equal(result.observed.signedIn, true);
  assert.equal(result.observed.account, "@b");
  assert.equal(
    (result.observed.evidence ?? []).some((item) => /isolation-unverified/.test(item)),
    false,
  );
  assert.equal(evaluateCarryoverOutcomeForTest(result).outcome, "verified-signed-in");
});

function evaluateCarryoverOutcomeForTest(result) {
  return evaluateCarryoverOutcome({
    observed: result.observed,
    expectedAccount: "@b",
    dbscDetected: result.dbscDetected,
    expectedTabId: 7,
  });
}

test("J30 runtime: sibling switcher or account change after reload fails isolation verification", async (t) => {
  for (const scenario of [
    {
      name: "switcher-restored-after-reload",
      reloadCookies: [
        {
          name: "auth_multi",
          value: JSON.stringify({ accounts: ["@a", "@b"] }),
          domain: ".x.com",
          path: "/",
        },
      ],
    },
    {
      name: "sibling-active-after-reload",
      reloadAccount: "@a",
    },
  ]) {
    const dir = await tempDir(t, `graft-carryover-runtime-${scenario.name}-`);
    await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
    const { browser, stats } = fakeRuntimeBrowser({
      account: "@b",
      ...(scenario.reloadCookies ? { reloadCookies: scenario.reloadCookies } : {}),
      ...(scenario.reloadAccount ? { reloadAccount: scenario.reloadAccount } : {}),
    });
    const runtime = createCarryoverRuntime(browser, dir);
    const scope = buildCarryoverScope({ site: "x.com", account: "@b" });
    const result = await runtime.importScoped({
      scope,
      profile: "eval",
      tabId: 7,
      bundle: {
        version: 1,
        createdAt: 1,
        origins: [],
        cookies: [
          { name: "auth_token", value: "cookie-secret", domain: ".x.com", path: "/" },
          { name: "ct0", value: "csrf-secret", domain: ".x.com", path: "/" },
        ],
      },
      revalidate: () => {},
    });
    assert.equal(stats().reloads, 1);
    const evaluated = evaluateCarryoverOutcomeForTest(result);
    assert.notEqual(evaluated.outcome, "verified-signed-in", scenario.name);
    if (scenario.reloadCookies)
      assert.equal(evaluated.reason, "isolation-unverified", scenario.name);
    else assert.equal(evaluated.reason, "account-mismatch", scenario.name);
  }
});

test("source export without a tabId resolves an open matching tab end-to-end", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
  const { browser } = fakeRuntimeBrowser({
    account: "@b",
    initialCookies: [
      { name: "auth_token", value: "cookie-secret", domain: ".x.com", path: "/" },
      { name: "ct0", value: "csrf-secret", domain: ".x.com", path: "/" },
    ],
  });
  const runtime = createCarryoverRuntime(browser, dir);
  const waiting = waitingFor(authEntry({ expected: { origin: "https://x.com", account: "@b" } }));
  const prepared = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ account: "@b", sourceProfile: "eval" }),
    { browser },
  );
  assert.equal(prepared.ok, true, prepared.error);
  const exported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    exportBody(prepared, { account: "@b", sourceProfile: "eval" }),
    { browser },
  );
  assert.equal(exported.ok, true, exported.error);
  assert.equal(exported.result.envelope.meta.cookies, 2);
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
    { browser },
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "verified-signed-in");
  assert.equal(imported.result.verifiedAccount, "@b");
});
