// Scoped site carryover pure scope/bounds, encrypted envelope, CDP export/import and outcome
// evaluation fixtures. Fake CDP only; no Chrome, no live credentials.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertEphemeralPublicKey,
  carryoverAad,
  createEphemeralKeyPair,
  openCarryover,
  sealCarryover,
} from "../dist/carryover-envelope.js";
import { CarryoverError } from "../dist/carryover-errors.js";
import { buildCarryoverScope, filterCarryoverBundle } from "../dist/site-carryover-scope.js";
import {
  exportScopedCarryoverViaCdp,
  importScopedCarryoverViaCdp,
} from "../dist/site-carryover-cdp.js";
import { dbscSignalFromHeaders, evaluateCarryoverOutcome } from "../dist/site-carryover-outcome.js";
import {
  SECRET_COOKIE,
  SECRET_LOCAL,
  SECRET_SESSION,
  REQUEST_ID,
  fakeCdp,
  fixtureBundle,
} from "./site-carryover-helpers.mjs";

test("scope includes only the approved site and auth subdomains, and exclusions fail closed", () => {
  const scope = buildCarryoverScope({ site: "x.com", account: "@acct" });
  assert.equal(scope.site, "x.com");
  assert.equal(scope.origin, "https://x.com");
  assert.ok(scope.origins.includes("https://x.com"));
  assert.ok(scope.origins.includes("https://accounts.x.com"), "auth subdomain included");
  assert.ok(scope.origins.includes("https://auth.x.com"), "auth subdomain included");
  assert.equal(scope.origins.length <= 16, true, "origins stay bounded");

  const explicit = buildCarryoverScope({
    site: "app.example.test",
    authSubdomains: ["auth.example.test"],
    authOrigins: ["https://login.example.test/"],
  });
  assert.ok(explicit.origins.includes("https://auth.example.test"));
  assert.ok(explicit.origins.includes("https://login.example.test"));
  assert.throws(
    () => buildCarryoverScope({ site: "google.com", excludedSites: ["google.com"] }),
    (error) => error instanceof CarryoverError && error.code === "SITE_EXCLUDED",
  );
  assert.throws(() => buildCarryoverScopeSafe("mail.google.com", ["google.com"]), /SITE_EXCLUDED/);
  assert.throws(
    () => buildCarryoverScope({ site: "x.com", authOrigins: ["https://evil.example"] }),
    /outside the approved site/,
  );
  const filtered = filterCarryoverBundle(fixtureBundle(), scope);
  assert.deepEqual(filtered.bundle.cookies.map((cookie) => cookie.name).sort(), [
    "auth_token",
    "sso_session",
  ]);
  assert.deepEqual(filtered.bundle.origins.map((origin) => origin.origin).sort(), [
    "https://accounts.x.com",
    "https://x.com",
  ]);
  assert.equal(filtered.skippedCookies, 2);
  assert.equal(filtered.skippedOrigins, 1);
  assert.equal(JSON.stringify(filtered.bundle).includes("must-not-travel"), false);
});

function buildCarryoverScopeSafe(site, excludedSites) {
  return buildCarryoverScope({ site, excludedSites });
}

test("scope bounds reject oversized values, too many cookies and too many storage entries", () => {
  const scope = buildCarryoverScope({ site: "x.com" });
  const base = fixtureBundle();
  const many = {
    ...base,
    cookies: Array.from({ length: 301 }, (_, index) => ({
      name: `c${index}`,
      value: "v",
      domain: ".x.com",
      path: "/",
    })),
  };
  assert.throws(
    () => filterCarryoverBundle(many, scope),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_BOUNDS",
  );
  const huge = {
    ...base,
    origins: [
      { origin: "https://x.com", localStorage: { k: "x".repeat(20_000) }, sessionStorage: {} },
    ],
  };
  assert.throws(
    () => filterCarryoverBundle(huge, scope),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_BOUNDS",
  );
});

test("ephemeral AES-256-GCM envelope round-trips, binds AAD and leaks no plaintext", () => {
  const destination = createEphemeralKeyPair();
  const binding = {
    version: 1,
    operation: "site-carryover",
    host: "box-host",
    profile: "eval",
    site: "x.com",
    account: "@acct",
    requestId: REQUEST_ID,
  };
  const scope = buildCarryoverScope({ site: "x.com", account: "@acct" });
  const bundle = filterCarryoverBundle(fixtureBundle(), scope).bundle;
  const sealed = sealCarryover({
    bundle,
    binding,
    peerPublicKey: destination.publicKey,
    createdAt: 42,
  });
  const text = JSON.stringify(sealed.envelope);
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION, "sso-value"])
    assert.equal(text.includes(secret), false, `${secret} must never appear in the envelope`);
  assert.equal(sealed.envelope.meta.cookies, 2);
  assert.equal(sealed.summary.cookies, 2);
  assert.equal(sealed.envelope.createdAt, 42);
  const opened = openCarryover({
    envelope: sealed.envelope,
    binding,
    privateKey: destination.privateKey,
  });
  assert.deepEqual(opened.bundle, bundle);
  const again = sealCarryover({ bundle, binding, peerPublicKey: destination.publicKey });
  assert.notEqual(again.envelope.iv, sealed.envelope.iv);
  assert.notEqual(again.envelope.publicKey, sealed.envelope.publicKey);
  assert.notEqual(again.envelope.ciphertext, sealed.envelope.ciphertext);
  assert.equal(carryoverAad(binding).toString("utf8").includes("x.com"), true);
});

test("envelope fails closed on wrong key, changed binding, tampering and malformed input", () => {
  const destination = createEphemeralKeyPair();
  const binding = {
    version: 1,
    operation: "site-carryover",
    host: "box-host",
    profile: "eval",
    site: "x.com",
    account: "@acct",
    requestId: REQUEST_ID,
  };
  const bundle = filterCarryoverBundle(
    fixtureBundle(),
    buildCarryoverScope({ site: "x.com", account: "@acct" }),
  ).bundle;
  const sealed = sealCarryover({ bundle, binding, peerPublicKey: destination.publicKey });
  const wrongBinding = { ...binding, host: "other-host" };
  assert.throws(
    () =>
      openCarryover({
        envelope: sealed.envelope,
        binding: wrongBinding,
        privateKey: destination.privateKey,
      }),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_DECRYPT_FAILED",
  );
  const wrongKey = createEphemeralKeyPair();
  assert.throws(
    () => openCarryover({ envelope: sealed.envelope, binding, privateKey: wrongKey.privateKey }),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_DECRYPT_FAILED",
  );
  const ciphertext = Buffer.from(sealed.envelope.ciphertext, "base64");
  ciphertext[0] ^= 0xff;
  assert.throws(
    () =>
      openCarryover({
        envelope: { ...sealed.envelope, ciphertext: ciphertext.toString("base64") },
        binding,
        privateKey: destination.privateKey,
      }),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_DECRYPT_FAILED",
  );
  assert.throws(
    () =>
      openCarryover({
        envelope: { ...sealed.envelope, version: 2 },
        binding,
        privateKey: destination.privateKey,
      }),
    (error) => error instanceof CarryoverError && error.code === "CARRYOVER_INVALID_ENVELOPE",
  );
  assert.throws(() => assertEphemeralPublicKey("short"), /CARRYOVER_INVALID_ENVELOPE|32 bytes/);
});

test("scoped CDP export filters unrelated cookies/storage; import writes only scope and reloads", async () => {
  const scope = buildCarryoverScope({ site: "x.com", account: "@acct" });
  const exported = await exportScopedCarryoverViaCdp(
    fakeCdp({
      "Network.getCookies": () => ({
        cookies: [
          ...fixtureBundle().cookies,
          { name: "unrelated", value: "nope", domain: "unrelated.test", path: "/" },
        ],
      }),
      "DOMStorage.enable": () => ({}),
      "DOMStorage.getDOMStorageItems": (params) =>
        params.storageId.securityOrigin === "https://x.com"
          ? { entries: [["authToken", SECRET_LOCAL]] }
          : params.storageId.securityOrigin === "https://accounts.x.com"
            ? { entries: [["sso", "sso-value"]] }
            : params.storageId.securityOrigin === "https://evil.example"
              ? { entries: [["stolen", "must-not-travel"]] }
              : { entries: [] },
    }).send,
    scope,
  );
  assert.deepEqual(exported.bundle.cookies.map((cookie) => cookie.name).sort(), [
    "auth_token",
    "sso_session",
  ]);
  assert.deepEqual(exported.bundle.origins.map((origin) => origin.origin).sort(), [
    "https://accounts.x.com",
    "https://x.com",
  ]);
  assert.equal(exported.skippedCookies, 3);

  const { send, calls } = fakeCdp({
    "Network.getCookies": () => ({
      cookies: [
        { name: "stale", value: "old", domain: ".x.com", path: "/" },
        { name: "other", value: "keep", domain: "other.test", path: "/" },
      ],
    }),
    "Network.deleteCookies": () => ({}),
    "Network.setCookies": () => ({}),
    "DOMStorage.enable": () => ({}),
    "DOMStorage.clear": () => ({}),
    "DOMStorage.setDOMStorageItem": () => ({}),
    "Page.enable": () => ({}),
    "Page.navigate": () => ({}),
  });
  const summary = await importScopedCarryoverViaCdp(send, fixtureBundle(), {
    scope,
    url: "https://x.com/home",
  });
  assert.equal(summary.reloaded, "navigate");
  assert.equal(summary.summary.importedCookies, 2);
  assert.deepEqual(
    calls.filter((call) => call.method === "Network.deleteCookies").map((call) => call.params.name),
    ["stale"],
  );
  const set = calls.find((call) => call.method === "Network.setCookies");
  assert.deepEqual(set.params.cookies.map((cookie) => cookie.name).sort(), [
    "auth_token",
    "sso_session",
  ]);
  const writes = calls.filter((call) => call.method === "DOMStorage.setDOMStorageItem");
  assert.deepEqual(
    writes.map((call) => [call.params.storageId.securityOrigin, call.params.key]),
    [
      ["https://x.com", "authToken"],
      ["https://x.com", "step"],
      ["https://accounts.x.com", "sso"],
    ],
  );
  assert.equal(
    calls.some(
      (call) => call.method === "Page.navigate" && call.params.url === "https://x.com/home",
    ),
    true,
  );
  assert.equal(JSON.stringify(summary).includes(SECRET_COOKIE), false);
  const reloaded = await importScopedCarryoverViaCdp(
    fakeCdp({
      "Network.getCookies": () => ({ cookies: [] }),
      "Network.setCookies": () => ({}),
      "DOMStorage.enable": () => ({}),
      "DOMStorage.clear": () => ({}),
      "DOMStorage.setDOMStorageItem": () => ({}),
      "Page.enable": () => ({}),
      "Page.reload": () => ({}),
    }).send,
    fixtureBundle(),
    { scope, reload: true },
  );
  assert.equal(reloaded.reloaded, "reload");
});

test("outcome evaluation never infers success; DBSC, 2FA and rejection fall back", () => {
  const expectedAccount = "@acct";
  assert.deepEqual(
    evaluateCarryoverOutcome({
      observed: {
        signedIn: true,
        account: "@acct",
        document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
        evidence: ["account text observed"],
      },
      expectedAccount,
      dbscDetected: false,
    }),
    { outcome: "verified-signed-in", verifiedAccount: "@acct" },
  );
  assert.equal(
    evaluateCarryoverOutcome({
      observed: {
        signedIn: true,
        account: "@acct",
        document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
      },
      expectedAccount,
      dbscDetected: true,
    }).reason,
    "dbsc",
  );
  assert.equal(
    evaluateCarryoverOutcome({
      observed: { signedIn: false, challenge: "two-factor", evidence: ["two-factor wording"] },
      expectedAccount,
      dbscDetected: false,
    }).reason,
    "two-factor",
  );
  assert.equal(
    evaluateCarryoverOutcome({
      observed: { signedIn: false, evidence: ["sign-in form observed", "readiness: login"] },
      expectedAccount,
      dbscDetected: false,
    }).reason,
    "cookies-rejected",
  );
  assert.equal(
    evaluateCarryoverOutcome({
      observed: { signedIn: true, account: "@other" },
      expectedAccount,
      dbscDetected: false,
    }).reason,
    "account-mismatch",
  );
  assert.equal(
    evaluateCarryoverOutcome({ observed: undefined, expectedAccount, dbscDetected: false }).reason,
    "observation-unknown",
  );
  assert.equal(dbscSignalFromHeaders({ "sec-session-id": "abc" }), true);
  assert.equal(dbscSignalFromHeaders({ "content-type": "text/html" }), false);
});

test("identity verification does not trust siblings, prefixes, or login page labels", () => {
  const document = { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" };
  for (const observed of [
    { signedIn: true, account: "@alice", accounts: ["@bob"], document },
    { signedIn: true, account: "@bobby", document },
    { signedIn: true, account: "@bob", document: { ...document, url: "https://x.com/login" } },
    { signedIn: true, account: "@bob" },
  ])
    assert.notEqual(
      evaluateCarryoverOutcome({
        observed,
        expectedAccount: "@bob",
        dbscDetected: false,
      }).outcome,
      "verified-signed-in",
    );
});
