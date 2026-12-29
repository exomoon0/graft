// Focused security and compatibility tests for least-privilege Boost GM grants and @connect.
import assert from "node:assert/strict";
import test from "node:test";
import {
  GM_OP_GRANTS,
  LOCAL_BOOST_GM_APIS,
  effectiveConnect,
  effectiveGrants,
  exposeGm,
  isConnectAllowed,
  isOperationGranted,
  isRuntimeApiAllowed,
  normalizeBoost,
  socketRefusal,
} from "../build-test/lib.mjs";

const makeBoost = (overrides = {}) =>
  normalizeBoost({
    id: "boost-1",
    name: "Test boost",
    kind: "boost",
    sites: [{ type: "domain", value: "a.test" }],
    ...overrides,
  });

test("kind === 'boost' no longer bypasses privileged GM_* @grant checks", () => {
  const ungranted = makeBoost();
  const privilegedOps = Object.keys(GM_OP_GRANTS);
  assert.ok(privilegedOps.length >= 18);
  for (const op of privilegedOps) {
    assert.equal(
      isOperationGranted(ungranted, op),
      false,
      `ungranted boost must be denied privileged op ${op}`,
    );
  }
  // Explicitly verify the highest-risk operations named in the audit.
  for (const op of [
    "cookie.list",
    "cookie.set",
    "cookie.delete",
    "xhr",
    "ws",
    "ws.send",
    "ws.close",
    "download",
    "tab.open",
    "clipboard",
    "liveView.push",
    "api",
    "companion",
    "notify",
  ]) {
    assert.equal(isOperationGranted(ungranted, op), false, op);
  }
  // Non-privileged lifecycle/storage ops stay allowed without grants.
  for (const op of [
    "started",
    "stopped",
    "error",
    "values.get",
    "values.set",
    "css.insert",
    "log",
  ]) {
    assert.equal(isOperationGranted(ungranted, op), true, op);
  }
});

test("explicit GM_ and GM. grants allow only the granted operations", () => {
  const boost = makeBoost({
    grants: ["GM_xmlhttpRequest", "GM.cookie", "GM.api"],
  });
  assert.deepEqual(effectiveGrants(boost), ["GM_xmlhttpRequest", "GM.cookie", "GM.api"]);

  assert.equal(isOperationGranted(boost, "xhr"), true);
  assert.equal(isOperationGranted(boost, "cookie.list"), true);
  assert.equal(isOperationGranted(boost, "cookie.set"), true);
  assert.equal(isOperationGranted(boost, "cookie.delete"), true);
  assert.equal(isOperationGranted(boost, "api"), true);

  // Unrelated privileged ops remain denied.
  assert.equal(isOperationGranted(boost, "ws"), false);
  assert.equal(isOperationGranted(boost, "download"), false);
  assert.equal(isOperationGranted(boost, "clipboard"), false);
  assert.equal(isOperationGranted(boost, "tab.open"), false);
  assert.equal(isOperationGranted(boost, "companion"), false);
  assert.equal(isOperationGranted(boost, "liveView.push"), false);
});

test("GM.xmlHttpRequest and GM_xmlhttpRequest aliases are both accepted", () => {
  assert.equal(isOperationGranted(makeBoost({ grants: ["GM.xmlHttpRequest"] }), "xhr"), true);
  assert.equal(isOperationGranted(makeBoost({ grants: ["GM_xmlhttpRequest"] }), "xhr"), true);
  assert.equal(isOperationGranted(makeBoost({ grants: ["GM.webSocket"] }), "ws"), true);
  assert.equal(isOperationGranted(makeBoost({ grants: ["GM_webSocket"] }), "ws.send"), true);
});

test("kind === 'boost' denies unapproved cross-origin @connect destinations", () => {
  const ungranted = makeBoost();
  assert.deepEqual(effectiveConnect(ungranted), []);
  // Same-host requests stay allowed.
  assert.equal(isConnectAllowed(ungranted, "https://a.test/data", "https://a.test/"), true);
  // Cross-origin destinations are denied by default.
  assert.equal(isConnectAllowed(ungranted, "https://evil.test/secret", "https://a.test/"), false);
  assert.equal(isConnectAllowed(ungranted, "https://api.test/data", "https://a.test/"), false);
  assert.equal(isConnectAllowed(ungranted, "https://evil.test/secret", undefined), false);
  // WebSocket refusal uses the same explicit connect list.
  assert.match(
    socketRefusal("wss://evil.test/socket", {
      connect: effectiveConnect(ungranted),
      pageUrl: "https://a.test/",
    }),
    /@connect/,
  );
});

test("explicit @connect hosts allow matching destinations and subdomains while denying others", () => {
  const boost = makeBoost({ connect: ["api.test", " localhost ", "api.test", ""] });
  assert.deepEqual(effectiveConnect(boost), ["api.test", "localhost"]);
  assert.equal(isConnectAllowed(boost, "https://api.test/v1", "https://a.test/"), true);
  assert.equal(isConnectAllowed(boost, "https://v2.api.test/v1", "https://a.test/"), true);
  assert.equal(isConnectAllowed(boost, "http://127.0.0.1:8080/x", "https://a.test/"), true);
  assert.equal(isConnectAllowed(boost, "https://evil.test/x", "https://a.test/"), false);
  assert.equal(
    socketRefusal("wss://live.api.test/stream", {
      connect: effectiveConnect(boost),
      pageUrl: "https://a.test/",
    }),
    undefined,
  );
  assert.match(
    socketRefusal("wss://evil.test/stream", {
      connect: effectiveConnect(boost),
      pageUrl: "https://a.test/",
    }),
    /@connect/,
  );
});

test("normalizeBoost preserves legacy boosts without silent privilege escalation", () => {
  const legacy = makeBoost({ css: "body { color: red; }", js: "GM_setValue('k', 1);" });
  assert.equal(legacy.meta, undefined);
  assert.deepEqual(effectiveGrants(legacy), []);
  assert.deepEqual(effectiveConnect(legacy), []);
  assert.equal(isOperationGranted(legacy, "xhr"), false);
  assert.equal(isConnectAllowed(legacy, "https://other.test/", "https://a.test/"), false);

  // Explicit meta.grant/meta.connect merges cleanly with top-level convenience fields.
  const merged = normalizeBoost({
    id: "boost-2",
    name: "Merged",
    kind: "boost",
    sites: ["a.test"],
    meta: {
      name: "Merged",
      match: [],
      include: [],
      exclude: [],
      excludeMatch: [],
      grant: ["GM_cookie"],
      require: [],
      resource: [],
      connect: ["one.test"],
      tags: [],
      antifeatures: [],
      raw: {},
    },
    grants: ["GM_cookie", "GM.xmlHttpRequest"],
    connect: ["two.test"],
  });
  assert.deepEqual(merged.meta.grant, ["GM_cookie", "GM.xmlHttpRequest"]);
  assert.deepEqual(merged.meta.connect, ["one.test", "two.test"]);
});

test("runtime exposeGm enforces explicit grants for privileged APIs even if grantAll is true", () => {
  const fakeApis = Object.fromEntries(
    [
      ...LOCAL_BOOST_GM_APIS,
      "xmlhttpRequest",
      "webSocket",
      "cookie",
      "download",
      "notification",
    ].map((name) => [name, () => name]),
  );
  const boostGlobals = exposeGm(
    {
      config: {
        id: "b1",
        nonce: "n",
        world: "isolated",
        grants: ["GM_xmlhttpRequest"],
        localBoostApis: true,
        grantAll: true,
        values: {},
        resources: {},
        info: {},
      },
      transport: {},
      tracker: {},
      report: () => undefined,
    },
    {},
    fakeApis,
  );
  // Local non-privileged helpers stay exposed for kind === "boost".
  assert.equal(typeof boostGlobals.GM_getValue, "function");
  assert.equal(typeof boostGlobals.GM_setValue, "function");
  assert.equal(typeof boostGlobals.GM_addStyle, "function");
  assert.equal(typeof boostGlobals.GM_onStop, "function");
  // Explicitly granted privileged API is exposed.
  assert.equal(typeof boostGlobals.GM_xmlhttpRequest, "function");
  assert.equal(typeof boostGlobals.GM.xmlHttpRequest, "function");
  // Ungranted privileged APIs are NOT exposed, even with legacy grantAll: true.
  assert.equal(boostGlobals.GM_webSocket, undefined);
  assert.equal(boostGlobals.GM_cookie, undefined);
  assert.equal(boostGlobals.GM_download, undefined);
  assert.equal(boostGlobals.GM_notification, undefined);

  // Userscripts (localBoostApis: false) still require @grant even for local helpers.
  assert.equal(isRuntimeApiAllowed({ grants: [], localBoostApis: false }, "getValue"), false);
  assert.equal(isRuntimeApiAllowed({ grants: [], localBoostApis: true }, "getValue"), true);
  assert.equal(
    isRuntimeApiAllowed({ grants: [], localBoostApis: true }, "xmlhttpRequest", "xmlHttpRequest"),
    false,
  );
  assert.equal(
    isRuntimeApiAllowed(
      { grants: ["GM.xmlHttpRequest"], localBoostApis: true },
      "xmlhttpRequest",
      "xmlHttpRequest",
    ),
    true,
  );
});
