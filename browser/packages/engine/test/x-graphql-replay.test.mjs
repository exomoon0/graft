// Mapped X GraphQL replay: live sign-in headers (Authorization, CSRF, transaction id) are
// remembered from the site's own traffic, shared across x.com/api.x.com, kept in
// chrome.storage.session across an MV3 worker restart, and never stored in page code as
// placeholders.
import assert from "node:assert/strict";
import test from "node:test";

const stored = {};
globalThis.chrome = {
  storage: {
    session: {
      get: async (key) => (key in stored ? { [key]: stored[key] } : {}),
      set: async (items) => Object.assign(stored, items),
    },
  },
};

const { rememberSessionHeaders, sessionHeadersFor, loadSessionHeaders } =
  await import("../dist/native-browser-session-headers.js");
const { parsePageCall, preparePageCall } = await import("../dist/native-browser-page-call.js");
const { SealVault } = await import("../dist/native-browser-seal.js");

const GRAPHQL = "https://x.com/i/api/graphql/DrWS8jRKzpxEpoUlbfPw/UserOriginalsTimeline";

test("X live auth headers are remembered and shared by x.com and api.x.com, not cookies", () => {
  rememberSessionHeaders(GRAPHQL, {
    authorization: "Bearer live-x-bearer",
    "x-csrf-token": "csrf-live-123",
    "x-client-transaction-id": "tx-live-456",
    "x-twitter-active-user": "yes",
    "x-twitter-auth-type": "OAuth2Session",
    "x-twitter-client-language": "en",
    cookie: "auth_token=cookie-secret; ct0=csrf-cookie",
  });
  const exact = sessionHeadersFor(GRAPHQL);
  assert.equal(exact.authorization, "Bearer live-x-bearer");
  assert.equal(exact["x-csrf-token"], "csrf-live-123");
  assert.equal(exact["x-client-transaction-id"], "tx-live-456");
  assert.equal(exact["x-twitter-active-user"], "yes");
  assert.equal(exact.cookie, undefined);
  const api = sessionHeadersFor(
    "https://api.x.com/i/api/graphql/DrWS8jRKzpxEpoUlbfPw/UserOriginalsTimeline",
  );
  assert.equal(api.authorization, "Bearer live-x-bearer");
  assert.equal(api["x-csrf-token"], "csrf-live-123");
});

test("remembered headers survive a service-worker restart through chrome.storage.session", async () => {
  rememberSessionHeaders(GRAPHQL, {
    authorization: "Bearer stored-bearer",
    "x-csrf-token": "csrf-stored",
    "x-client-transaction-id": "tx-stored",
  });
  await new Promise((done) => setImmediate(done));
  await new Promise((done) => setImmediate(done));
  assert.ok(Array.isArray(stored["graft-session-headers"]));
  const fresh = await import(
    `../dist/native-browser-session-headers.js?restart=${Date.now()}-${Math.random()}`
  );
  await fresh.loadSessionHeaders();
  const headers = fresh.sessionHeadersFor(GRAPHQL);
  assert.equal(headers.authorization, "Bearer stored-bearer");
  assert.equal(headers["x-csrf-token"], "csrf-stored");
  assert.equal(headers["x-client-transaction-id"], "tx-stored");
  assert.deepEqual(fresh.sessionHeadersFor("https://unrelated.example/api"), {});
});

test("preparePageCall sends the remembered authorization and CSRF, never a placeholder", async () => {
  await loadSessionHeaders();
  rememberSessionHeaders(GRAPHQL, {
    authorization: "Bearer page-bearer",
    "x-csrf-token": "csrf-page",
    "x-client-transaction-id": "tx-page",
  });
  const call = parsePageCall({
    target: { tabId: 1 },
    request: {
      url: GRAPHQL,
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "<redacted>",
        "x-csrf-token": "<redacted>",
        "x-client-transaction-id": "<redacted>",
        "x-twitter-active-user": "yes",
      },
      body: '{"operationName":"UserOriginalsTimeline"}',
      pageHeaders: ["authorization", "x-csrf-token", "x-client-transaction-id"],
    },
    auth: [
      {
        name: "csrfToken",
        type: "csrf",
        in: "header",
        key: "x-csrf-token",
        source: { kind: "cookie", name: "ct0" },
      },
    ],
    via: "fetch",
    crossSite: false,
  });
  const expression = preparePageCall(
    new SealVault(),
    "https://x.com/home",
    call,
    sessionHeadersFor,
  );
  const arg = JSON.parse(expression.slice(expression.lastIndexOf(")(") + 2, -1));
  assert.notEqual(arg.headers.authorization, "<redacted>");
  assert.equal(arg.headers.authorization, undefined, "placeholder dropped from request headers");
  assert.equal(arg.borrowed.authorization, "Bearer page-bearer");
  assert.equal(arg.borrowed["x-csrf-token"], "csrf-page");
  assert.equal(arg.borrowed["x-client-transaction-id"], "tx-page");
  assert.equal(arg.headers["x-twitter-active-user"], "yes");
  assert.doesNotMatch(expression, /<redacted>|graft-sealed:/);
});
