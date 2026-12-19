// Scoped site carryover runtime regressions: destination reload verification (J30/F1), the
// pre-export source active-account guard (J30/F2), restart fencing (J32) and the reachable
// live hand-off link (J31). Fake CDP only; no Chrome or live secrets.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { clearPreparedCarryoverSessions } from "../dist/core-carryover.js";
import { writeDaemonCarryoverPolicy } from "../dist/carryover-policy.js";
import { evaluateCarryoverOutcome } from "../dist/site-carryover-outcome.js";
import { createCarryoverRuntime } from "../dist/site-carryover-runtime.js";
import { buildCarryoverScope } from "../dist/site-carryover-scope.js";
import {
  authEntry,
  callCarryover,
  exportBody,
  importBody,
  prepareBody,
  tempDir,
  waitingFor,
} from "./site-carryover-helpers.mjs";

/** The mutable destination-tab state one fake browser profile shows. */
function fakeDestinationState(options) {
  const {
    reloadCookies = [],
    reloadAccount,
    account = "@b",
    initialCookies = [],
    loadEvent = "normal",
    epochOnReload = "increment",
    commitDelayMs = 0,
    storageError,
  } = options;
  return {
    reloadCookies,
    reloadAccount,
    loadEvent,
    epochOnReload,
    commitDelayMs,
    storageError,
    url: "https://x.com/settings",
    epoch: 0,
    accountNow: account,
    reloads: 0,
    observations: 0,
    cookieReads: 0,
    cookies: initialCookies.map((cookie) => ({ ...cookie })),
    storage: new Map(),
    listeners: new Set(),
    emit(method, params = {}) {
      for (const listener of this.listeners) listener("profile-1", 7, method, params);
    },
  };
}

function fakeCdpHandlers(state) {
  const storageKey = (params) =>
    `${params.storageId?.securityOrigin}:${params.storageId?.isLocalStorage}`;
  return {
    "Network.enable": () => ({}),
    "DOMStorage.enable": () => ({}),
    "Page.enable": () => ({}),
    "Network.getCookies": () => {
      state.cookieReads += 1;
      return { cookies: state.cookies.map((c) => ({ ...c })) };
    },
    "Network.deleteCookies": (params) => {
      state.cookies = state.cookies.filter(
        (c) => !(c.name === params.name && c.domain === params.domain && c.path === params.path),
      );
      return {};
    },
    "Network.setCookies": (params) => {
      for (const cookie of params.cookies ?? []) state.cookies.push({ ...cookie });
      return {};
    },
    "DOMStorage.getDOMStorageItems": (params) => {
      if (state.storageError) throw new Error(state.storageError);
      return { entries: Object.entries(state.storage.get(storageKey(params)) ?? {}) };
    },
    "DOMStorage.clear": (params) => {
      state.storage.set(storageKey(params), {});
      return {};
    },
    "DOMStorage.setDOMStorageItem": (params) => {
      const key = storageKey(params);
      const map = state.storage.get(key) ?? {};
      map[params.key] = params.value;
      state.storage.set(key, map);
      return {};
    },
    "Page.navigate": (params) => {
      state.url = params.url;
      state.epoch += 1;
      Promise.resolve().then(() => state.emit("Page.loadEventFired"));
      return {};
    },
    "Page.reload": () => fakeReload(state),
    "Page.getFrameTree": () => ({
      frameTree: { frame: { id: "main", loaderId: String(state.epoch), url: state.url } },
    }),
    "Runtime.evaluate": () => {
      state.observations += 1;
      return {
        result: { value: { url: state.url, hasLoginForm: false, account: state.accountNow } },
      };
    },
  };
}

/** One reload: a new epoch (unless held back), reload-time cookies/account, then the load event. */
function fakeReload(state) {
  state.reloads += 1;
  if (state.epochOnReload !== "same") state.epoch += 1;
  for (const cookie of state.reloadCookies) state.cookies.push({ ...cookie });
  if (state.reloadAccount) state.accountNow = state.reloadAccount;
  const emitLoad = () => {
    if (state.loadEvent === "normal") state.emit("Page.loadEventFired");
    else if (state.loadEvent === "other-tab")
      for (const listener of state.listeners) listener("profile-1", 99, "Page.loadEventFired", {});
  };
  if (state.commitDelayMs > 0) setTimeout(emitLoad, state.commitDelayMs);
  else Promise.resolve().then(emitLoad);
  return {};
}

function fakeRuntimeBrowser(options = {}) {
  const state = fakeDestinationState(options);
  const handlers = fakeCdpHandlers(state);
  const send = async (method, params = {}) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected CDP method: ${method}`);
    return handler(params);
  };
  const session = {
    send,
    onEvent(handler) {
      state.listeners.add(handler);
      return () => state.listeners.delete(handler);
    },
    close() {},
  };
  const target = { clientInstanceId: "profile-1", tabId: 7 };
  const link = {
    remoteViewTabs: () => [
      ...(options.hideTabAfterReload && state.reloads > 0
        ? []
        : [
            {
              tabId: 7,
              browser: "profile-1",
              url: "https://x.com/settings",
              title: "",
              active: true,
            },
          ]),
    ],
    resolveHandoffTab: async () => ({ target, chatId: "chat-1", title: "" }),
    resolveRemoteViewTab: async () => ({ target, chatId: "chat-1", title: "" }),
    remoteViewChannel: () => ({ command: (_target, method, params) => send(method, params) }),
    cdpSession: () => session,
  };
  const pinned = new Map();
  const browser = {
    connectedBrowsers: () => [{ clientInstanceId: "profile-1", urls: ["https://x.com/login"] }],
    pinChat: (chatId, id) => pinned.set(chatId, id),
    browserOf: (chatId) => pinned.get(chatId),
    remoteViewLink: () => link,
    tabHandoffs: () => ({ gate: { isPaused: () => false } }),
  };
  return {
    browser,
    stats: () => ({
      reloads: state.reloads,
      observations: state.observations,
      cookieReads: state.cookieReads,
    }),
  };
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

test("J30 runtime: empty/uninitialized destination DOMStorage passes while disabled/failed inspection fails closed", async (t) => {
  for (const storageError of [
    "DOMStorage.getDOMStorageItems: Storage not found",
    "Cannot find storage for origin https://x.com",
  ]) {
    const dir = await tempDir(t, "graft-carryover-domstorage-empty-");
    await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
    const { browser } = fakeRuntimeBrowser({ account: "@b", storageError });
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
    const evidence = (result.observed.evidence ?? []).join(" ");
    assert.match(evidence, /isolation-storage-empty/, storageError);
    assert.doesNotMatch(evidence, /isolation-unverified/, storageError);
    assert.equal(
      evaluateCarryoverOutcomeForTest(result).outcome,
      "verified-signed-in",
      storageError,
    );
  }

  // Disabled or failed DOMStorage inspection must fail closed (never verified-signed-in).
  for (const storageError of ["DOMStorage is not enabled", "CDP transport error"]) {
    const dir = await tempDir(t, "graft-carryover-domstorage-fail-");
    await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
    const { browser } = fakeRuntimeBrowser({ account: "@b", storageError });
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
    const evidence = (result.observed.evidence ?? []).join(" ");
    assert.match(evidence, /isolation-unverified/, storageError);
    assert.equal(evaluateCarryoverOutcomeForTest(result).outcome, "fallback", storageError);
    assert.equal(
      evaluateCarryoverOutcomeForTest(result).reason,
      "isolation-unverified",
      storageError,
    );
  }
});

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

function importFixtureBundle() {
  return {
    version: 1,
    createdAt: 1,
    origins: [],
    cookies: [
      { name: "auth_token", value: "cookie-secret", domain: ".x.com", path: "/" },
      { name: "ct0", value: "csrf-secret", domain: ".x.com", path: "/" },
    ],
  };
}

test("F1/J30: reload timeout, unrelated events, unchanged epochs and unreadable documents fail as unverified", async (t) => {
  const scenarios = [
    {
      name: "no-event",
      options: { loadEvent: "none" },
      pattern: /did not commit a new document/,
    },
    {
      name: "unrelated-event",
      options: { loadEvent: "other-tab" },
      pattern: /did not commit a new document/,
    },
    {
      name: "unchanged-epoch",
      options: { epochOnReload: "same" },
      pattern: /epoch did not change after reload/,
    },
    {
      name: "unreadable-post-reload-document",
      options: { hideTabAfterReload: true },
      pattern: /document was not observed after reload/,
    },
  ];
  for (const scenario of scenarios) {
    const dir = await tempDir(t, `graft-carryover-reload-${scenario.name}-`);
    await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
    const { browser, stats } = fakeRuntimeBrowser({ account: "@b", ...scenario.options });
    const runtime = createCarryoverRuntime(browser, dir);
    const scope = buildCarryoverScope({ site: "x.com", account: "@b" });
    const result = await runtime.importScoped({
      scope,
      profile: "eval",
      tabId: 7,
      bundle: importFixtureBundle(),
      revalidate: () => {},
    });
    assert.equal(stats().reloads, 1, scenario.name);
    const evaluated = evaluateCarryoverOutcomeForTest(result);
    assert.notEqual(evaluated.outcome, "verified-signed-in", scenario.name);
    assert.equal(evaluated.reason, "isolation-unverified", scenario.name);
    assert.match((result.observed.evidence ?? []).join(" "), scenario.pattern, scenario.name);
  }
});

test("F1/J30: a reload timeout keeps the waiting request paused at the carryover level", async (t) => {
  const dir = await tempDir(t, "graft-carryover-reload-paused-");
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { browser } = fakeRuntimeBrowser({
    account: "@b",
    loadEvent: "none",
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
  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
    { browser },
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "fallback");
  assert.equal(imported.result.fallback.reason, "isolation-unverified");
  assert.match(imported.result.detail, /not verified \(isolation-unverified\)/);
  assert.deepEqual(waiting.resolved, [], "an unverified reload never resumes the waiting request");
});

test("F1/J30: a delayed commit with a distinct new epoch and fresh identity verifies", async (t) => {
  const dir = await tempDir(t, "graft-carryover-reload-delayed-");
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ "profile-1": "eval" }));
  const { browser, stats } = fakeRuntimeBrowser({ account: "@b", commitDelayMs: 25 });
  const runtime = createCarryoverRuntime(browser, dir);
  const scope = buildCarryoverScope({ site: "x.com", account: "@b" });
  const result = await runtime.importScoped({
    scope,
    profile: "eval",
    tabId: 7,
    bundle: importFixtureBundle(),
    revalidate: () => {},
  });
  assert.equal(stats().reloads, 1);
  assert.equal(result.observed.signedIn, true);
  assert.equal(result.observed.account, "@b");
  assert.equal(result.observed.document.navigationEpoch, "2", "a new committed document epoch");
  assert.equal(evaluateCarryoverOutcomeForTest(result).outcome, "verified-signed-in");
});
