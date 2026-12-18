import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionSyncError,
  cookieAppliesToOrigins,
  decryptSessionBundle,
  encryptSessionBundle,
  exportSessionViaCdp,
  importSessionViaCdp,
  inspectSessionBlobFormat,
  inspectSessionHeader,
  normalizeSessionOrigin,
  preflightSessionImport,
  readEncryptedSession,
  summarizeSessionBundle,
  validateSessionBundle,
  writeEncryptedSession,
} from "../dist/session-sync.js";
const PASSPHRASE = "correct horse battery staple";
function fixtureBundle() {
  return {
    version: 1,
    createdAt: 1_700_000_000_000,
    origins: [
      {
        origin: "https://portal.example.test",
        localStorage: { token: "local-secret", theme: "dark" },
        sessionStorage: { step: "2" },
      },
      {
        origin: "http://127.0.0.1:3000",
        localStorage: { dev: "yes" },
        sessionStorage: {},
      },
    ],
    cookies: [
      {
        name: "sid",
        value: "cookie-secret",
        domain: ".example.test",
        path: "/",
        expires: 1_800_000_000,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "csrf",
        value: "csrf-secret",
        domain: "portal.example.test",
        path: "/app",
      },
    ],
    userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    notes: "laptop to vps",
  };
}
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "graft-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fakeCdp(handlers) {
  const calls = [];
  const send = async (method, params) => {
    const resolved = params ?? {};
    calls.push({ method, params: resolved });
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected CDP method: ${method}`);
    return await handler(resolved);
  };
  return { send, calls };
}
test("encrypt and decrypt round-trips a full session bundle", () => {
  const bundle = fixtureBundle();
  const blob = encryptSessionBundle(bundle, PASSPHRASE, {
    scrypt: { N: 1_024 },
    now: () => 42,
  });
  assert.equal(blob.version, 1);
  assert.equal(blob.cipher, "aes-256-gcm");
  assert.equal(blob.kdf, "scrypt");
  assert.equal(blob.createdAt, 42);
  assert.equal(Buffer.from(blob.salt, "base64").length, 16);
  assert.equal(Buffer.from(blob.iv, "base64").length, 12);
  assert.equal(Buffer.from(blob.authTag, "base64").length, 16);
  assert.equal(blob.meta.originCount, 2);
  assert.equal(blob.meta.cookieCount, 2);
  assert.equal(blob.meta.localStorageEntries, 3);
  assert.equal(blob.meta.sessionStorageEntries, 1);
  const serialised = JSON.stringify(blob);
  assert.equal(serialised.includes("cookie-secret"), false);
  assert.equal(serialised.includes("local-secret"), false);
  const restored = decryptSessionBundle(blob, PASSPHRASE);
  assert.deepEqual(restored, bundle);
});
test("every encryption uses a fresh salt and IV", () => {
  const bundle = fixtureBundle();
  const first = encryptSessionBundle(bundle, PASSPHRASE, { scrypt: { N: 1_024 } });
  const second = encryptSessionBundle(bundle, PASSPHRASE, { scrypt: { N: 1_024 } });
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.ciphertext, second.ciphertext);
});
test("decryption fails closed on a wrong key, tampered ciphertext, or tampered tag", () => {
  const blob = encryptSessionBundle(fixtureBundle(), PASSPHRASE, { scrypt: { N: 1_024 } });
  assert.throws(
    () => decryptSessionBundle(blob, "wrong passphrase"),
    (error) => error instanceof SessionSyncError && error.code === "DECRYPT_FAILED",
  );
  const ciphertext = Buffer.from(blob.ciphertext, "base64");
  ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
  assert.throws(
    () => decryptSessionBundle({ ...blob, ciphertext: ciphertext.toString("base64") }, PASSPHRASE),
    /wrong key or tampered bytes/,
  );
  const tag = Buffer.from(blob.authTag, "base64");
  tag[0] = (tag[0] ?? 0) ^ 0x01;
  assert.throws(
    () => decryptSessionBundle({ ...blob, authTag: tag.toString("base64") }, PASSPHRASE),
    (error) => error instanceof SessionSyncError && error.code === "DECRYPT_FAILED",
  );
  const salt = Buffer.from(blob.salt, "base64");
  salt[0] = (salt[0] ?? 0) ^ 0x01;
  assert.throws(
    () => decryptSessionBundle({ ...blob, salt: salt.toString("base64") }, PASSPHRASE),
    (error) => error instanceof SessionSyncError && error.code === "DECRYPT_FAILED",
  );
});
test("decryption rejects malformed envelopes and unknown versions", () => {
  const blob = encryptSessionBundle(fixtureBundle(), PASSPHRASE, { scrypt: { N: 1_024 } });
  assert.throws(
    () => decryptSessionBundle("not json", PASSPHRASE),
    (error) => error instanceof SessionSyncError && error.code === "INVALID_BLOB",
  );
  assert.throws(
    () => decryptSessionBundle({ ...blob, version: 2 }, PASSPHRASE),
    (error) => error instanceof SessionSyncError && error.code === "UNSUPPORTED_VERSION",
  );
  assert.throws(
    () => decryptSessionBundle({ ...blob, cipher: "aes-128-cbc" }, PASSPHRASE),
    (error) => error instanceof SessionSyncError && error.code === "INVALID_BLOB",
  );
  const shortIv = Buffer.alloc(8).toString("base64");
  assert.throws(
    () => decryptSessionBundle({ ...blob, iv: shortIv }, PASSPHRASE),
    /IV must be 12 bytes/,
  );
  assert.throws(() => encryptSessionBundle(fixtureBundle(), ""), /must not be empty/);
});
test("bundle validation normalises origins and rejects hostile input", () => {
  const bundle = fixtureBundle();
  const normalised = validateSessionBundle({
    ...bundle,
    origins: [
      { origin: "https://Portal.Example.Test/ignored?x=1", localStorage: {}, sessionStorage: {} },
    ],
  });
  assert.equal(normalised.origins[0]?.origin, "https://portal.example.test");
  assert.throws(
    () => validateSessionBundle({ ...bundle, version: 99 }),
    (error) => error instanceof SessionSyncError && error.code === "UNSUPPORTED_VERSION",
  );
  assert.throws(
    () =>
      validateSessionBundle({
        ...bundle,
        origins: [{ origin: "ftp://example.test", localStorage: {}, sessionStorage: {} }],
      }),
    (error) => error instanceof SessionSyncError && error.code === "INSECURE_ORIGIN",
  );
  assert.throws(
    () => validateSessionBundle({ ...bundle, origins: [bundle.origins[0], bundle.origins[0]] }),
    /Duplicate origin/,
  );
  assert.throws(
    () =>
      validateSessionBundle({
        ...bundle,
        origins: [{ origin: "https://example.test", localStorage: { key: 5 }, sessionStorage: {} }],
      }),
    /must be a string/,
  );
  assert.throws(
    () => validateSessionBundle({ ...bundle, cookies: [{ name: "a", value: "b", domain: "x" }] }),
    /missing a string path/,
  );
});
test("origin normalisation keeps only scheme, host, and port", () => {
  assert.equal(normalizeSessionOrigin("https://example.test/a/b?c=1"), "https://example.test");
  assert.equal(normalizeSessionOrigin("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
  assert.throws(() => normalizeSessionOrigin("javascript:alert(1)"), /Only http\(s\) origins/);
  assert.throws(() => normalizeSessionOrigin("not a url"), /Not a valid origin/);
});
test("writeEncryptedSession writes a 0600 file with no plaintext and a readable header", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "nested", "session.enc");
  const written = writeEncryptedSession(path, fixtureBundle(), PASSPHRASE, {
    scrypt: { N: 1_024 },
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "nested")).mode & 0o777, 0o700);
  assert.ok(written.bytes > 0);
  assert.equal(written.fingerprint.length, 16);
  const text = readFileSync(path, "utf8");
  for (const secret of ["cookie-secret", "csrf-secret", "local-secret", "Mozilla/5.0"]) {
    assert.equal(text.includes(secret), false, `${secret} must never hit disk`);
  }
  const header = inspectSessionHeader(path);
  assert.equal(header.version, 1);
  assert.equal(header.cipher, "aes-256-gcm");
  assert.equal(header.originCount, 2);
  assert.equal(header.cookieCount, 2);
  assert.equal(header.localStorageEntries, 3);
  assert.equal(header.sessionStorageEntries, 1);
  assert.equal(header.fingerprint, written.fingerprint);
  assert.equal(JSON.stringify(header).includes("portal.example.test"), false);
  assert.deepEqual(readEncryptedSession(path, PASSPHRASE), fixtureBundle());
  assert.throws(
    () => readEncryptedSession(path, "wrong"),
    (error) => error instanceof SessionSyncError && error.code === "DECRYPT_FAILED",
  );
});
test("summarizeSessionBundle reports counts without values", () => {
  const summary = summarizeSessionBundle(fixtureBundle());
  assert.equal(summary.originCount, 2);
  assert.equal(summary.cookieCount, 2);
  assert.equal(summary.localStorageEntries, 3);
  assert.equal(summary.sessionStorageEntries, 1);
  assert.equal(summary.hasUserAgent, true);
  assert.deepEqual(summary.origins, [
    { origin: "https://portal.example.test", localStorage: 2, sessionStorage: 1 },
    { origin: "http://127.0.0.1:3000", localStorage: 1, sessionStorage: 0 },
  ]);
  assert.equal(JSON.stringify(summary).includes("secret"), false);
});
test("exportSessionViaCdp collects cookies, storage, and the user agent", async () => {
  const { send, calls } = fakeCdp({
    "Runtime.evaluate": () => ({ result: { value: "Mozilla/5.0 Test" } }),
    "Network.getCookies": () => ({
      cookies: [
        {
          name: "sid",
          value: "s3cret",
          domain: ".example.test",
          path: "/",
          expires: 1_800_000_000,
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
          session: false,
        },
        { name: "session", value: "temp", domain: "example.test", path: "/", expires: -1 },
        { bogus: true },
      ],
    }),
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": (params) => {
      const storage = params.storageId;
      if (storage.securityOrigin === "http://127.0.0.1:3000") {
        throw new Error("Storage not found");
      }
      return storage.isLocalStorage
        ? {
            entries: [
              ["token", "abc"],
              ["theme", "dark"],
            ],
          }
        : { entries: [["step", "3"]] };
    },
  });
  const result = await exportSessionViaCdp(send, {
    origins: ["https://example.test/app", "http://127.0.0.1:3000"],
    captureUserAgent: true,
    notes: "exported",
    now: () => 7,
  });
  assert.equal(result.bundle.version, 1);
  assert.equal(result.bundle.createdAt, 7);
  assert.equal(result.bundle.userAgent, "Mozilla/5.0 Test");
  assert.equal(result.bundle.notes, "exported");
  assert.deepEqual(
    result.bundle.origins.map((origin) => origin.origin),
    ["https://example.test", "http://127.0.0.1:3000"],
  );
  assert.deepEqual(result.bundle.origins[0]?.localStorage, { token: "abc", theme: "dark" });
  assert.deepEqual(result.bundle.origins[0]?.sessionStorage, { step: "3" });
  assert.deepEqual(result.bundle.origins[1], {
    origin: "http://127.0.0.1:3000",
    localStorage: {},
    sessionStorage: {},
  });
  assert.equal(result.bundle.cookies.length, 2);
  assert.deepEqual(result.bundle.cookies[1], {
    name: "session",
    value: "temp",
    domain: "example.test",
    path: "/",
  });
  assert.ok(result.warnings.some((warning) => warning.includes("Storage not found")));
  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "Runtime.evaluate",
      "Network.getCookies",
      "DOMStorage.enable",
      "DOMStorage.getDOMStorageItems",
      "DOMStorage.getDOMStorageItems",
      "DOMStorage.getDOMStorageItems",
      "DOMStorage.getDOMStorageItems",
    ],
  );
  const cookieCall = calls.find((call) => call.method === "Network.getCookies");
  assert.deepEqual(cookieCall?.params.urls, ["https://example.test", "http://127.0.0.1:3000"]);
});
test("exportSessionViaCdp requires origins and reports cookie failures", async () => {
  const empty = fakeCdp({});
  await assert.rejects(
    () => exportSessionViaCdp(empty.send, { origins: [] }),
    /at least one origin/,
  );
  const failing = fakeCdp({
    "Network.getCookies": () => {
      throw new Error("no tab");
    },
  });
  await assert.rejects(
    () => exportSessionViaCdp(failing.send, { origins: ["https://example.test"] }),
    (error) => error instanceof SessionSyncError && error.code === "CDP_FAILED",
  );
});
test("importSessionViaCdp dry run performs zero write calls", async () => {
  const { send, calls } = fakeCdp({});
  const summary = await importSessionViaCdp(send, fixtureBundle(), { dryRun: true });
  assert.equal(summary.dryRun, true);
  assert.equal(summary.origins, 2);
  assert.equal(summary.cookies, 2);
  assert.equal(summary.localStorageEntries, 3);
  assert.equal(summary.sessionStorageEntries, 1);
  assert.deepEqual(summary.detail, [
    { origin: "https://portal.example.test", localStorage: 2, sessionStorage: 1 },
    { origin: "http://127.0.0.1:3000", localStorage: 1, sessionStorage: 0 },
  ]);
  assert.equal(calls.length, 0);
});
test("importSessionViaCdp restores cookies in chunks and rewrites storage", async () => {
  const { send, calls } = fakeCdp({
    "Network.getCookies": () => ({ cookies: [] }),
    "Network.setCookies": () => ({}),
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": () => ({ entries: [] }),
    "DOMStorage.clear": () => ({}),
    "DOMStorage.setDOMStorageItem": () => ({}),
  });
  const bundle = {
    ...fixtureBundle(),
    cookies: [
      ...fixtureBundle().cookies,
      { name: "extra", value: "v", domain: ".example.test", path: "/" },
    ],
  };
  const summary = await importSessionViaCdp(send, bundle, { cookieChunkSize: 2 });
  assert.equal(summary.cookies, 3);
  assert.equal(summary.skippedCookies, 0);
  const cookieCalls = calls.filter((call) => call.method === "Network.setCookies");
  assert.equal(cookieCalls.length, 2);
  const firstChunk = cookieCalls[0]?.params.cookies ?? [];
  const secondChunk = cookieCalls[1]?.params.cookies ?? [];
  assert.equal(firstChunk.length, 2);
  assert.equal(secondChunk.length, 1);
  const firstCookie = firstChunk[0];
  assert.equal(firstCookie?.expires, 1_800_000_000);
  const sessionCookie = firstChunk[1];
  assert.equal(sessionCookie?.expires, -1);
  const clears = calls.filter((call) => call.method === "DOMStorage.clear");
  assert.equal(clears.length, 3, "one clear per non-empty storage bucket");
  const writes = calls.filter((call) => call.method === "DOMStorage.setDOMStorageItem");
  assert.deepEqual(
    writes.map((call) => [call.params.key, call.params.value]),
    [
      ["token", "local-secret"],
      ["theme", "dark"],
      ["step", "2"],
      ["dev", "yes"],
    ],
  );
  assert.deepEqual(writes[0]?.params.storageId, {
    securityOrigin: "https://portal.example.test",
    isLocalStorage: true,
  });
});
test("importSessionViaCdp honours origin filters and include switches", async () => {
  const { send, calls } = fakeCdp({
    "Network.getCookies": () => ({ cookies: [] }),
    "Network.setCookies": () => ({}),
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": () => ({ entries: [] }),
    "DOMStorage.clear": () => ({}),
    "DOMStorage.setDOMStorageItem": () => ({}),
  });
  const summary = await importSessionViaCdp(send, fixtureBundle(), {
    origins: ["https://portal.example.test"],
    replaceStorage: false,
  });
  assert.equal(summary.origins, 1);
  assert.equal(summary.skippedCookies, 0, "the localhost bundle has no cookies");
  const cookies = calls.find((call) => call.method === "Network.setCookies");
  assert.equal((cookies?.params.cookies ?? []).length, 2);
  assert.equal(
    calls.filter((call) => call.method === "DOMStorage.clear").length,
    0,
    "replaceStorage false skips clearing",
  );
  calls.length = 0;
  const countsOnly = await importSessionViaCdp(send, fixtureBundle(), {
    includeCookies: false,
    includeStorage: false,
  });
  assert.equal(countsOnly.cookies, 0);
  assert.equal(countsOnly.localStorageEntries, 0);
  assert.equal(countsOnly.sessionStorageEntries, 0);
  assert.equal(calls.length, 0);
});
test("cookieAppliesToOrigins matches parent domains only", () => {
  const cookie = { name: "a", value: "b", domain: ".example.test", path: "/" };
  assert.equal(cookieAppliesToOrigins(cookie, ["https://portal.example.test"]), true);
  assert.equal(cookieAppliesToOrigins(cookie, ["https://example.test"]), true);
  assert.equal(cookieAppliesToOrigins(cookie, ["https://notexample.test"]), false);
  assert.equal(
    cookieAppliesToOrigins({ ...cookie, domain: "other.test" }, ["https://example.test"]),
    false,
  );
});
test("crafted extreme scrypt parameters are rejected fast", () => {
  const blob = encryptSessionBundle(fixtureBundle(), PASSPHRASE, { scrypt: { N: 1_024 } });
  for (const kdfParams of [
    { ...blob.kdfParams, N: 2 ** 30 },
    { ...blob.kdfParams, N: 2 ** 21 },
    { ...blob.kdfParams, N: 512 },
    { ...blob.kdfParams, r: 1_000_000 },
    { ...blob.kdfParams, r: 33 },
    { ...blob.kdfParams, p: 1_000 },
    { ...blob.kdfParams, N: 1_048_576, r: 32 },
  ]) {
    const started = Date.now();
    assert.throws(
      () => decryptSessionBundle({ ...blob, kdfParams }, PASSPHRASE),
      (error) => error instanceof SessionSyncError && error.code === "DECRYPT_FAILED",
      JSON.stringify(kdfParams),
    );
    assert.ok(Date.now() - started < 500, "rejection must not run the KDF");
  }
});

const FIXTURE_DIR = new URL("./fixtures/session-portability/", import.meta.url);
const FIXTURE_KEY = "fixture passphrase only";
const WRITE_METHODS = new Set([
  "Network.setCookies",
  "DOMStorage.clear",
  "DOMStorage.setDOMStorageItem",
  "DOMStorage.removeDOMStorageItem",
]);

test("session portability format fixture: compatible blob validates, foreign format fails clearly", () => {
  const valid = readFileSync(new URL("v1.blob.json", FIXTURE_DIR), "utf8");
  const format = inspectSessionBlobFormat(valid);
  assert.equal(format.version, 1);
  assert.equal(format.cipher, "aes-256-gcm");
  assert.equal(format.kdf, "scrypt");
  assert.equal(JSON.stringify(format).includes("fixture"), false, "format has counts only");
  const bundle = decryptSessionBundle(valid, FIXTURE_KEY);
  assert.equal(bundle.version, 1);
  assert.equal(bundle.origins[0]?.origin, "https://fixture.example.test");
  assert.equal(bundle.cookies[0]?.name, "fixture_session");
  const foreign = readFileSync(new URL("foreign-format.json", FIXTURE_DIR), "utf8");
  assert.throws(
    () => inspectSessionBlobFormat(foreign),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "UNSUPPORTED_VERSION" &&
      /Unsupported encrypted bundle version: 2/.test(error.message),
  );
  assert.throws(
    () => decryptSessionBundle(foreign, FIXTURE_KEY),
    (error) => error instanceof SessionSyncError && error.code === "UNSUPPORTED_VERSION",
  );
  assert.throws(
    () => validateSessionBundle({ ...bundle, version: 2 }),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "UNSUPPORTED_VERSION" &&
      /Unsupported session bundle version: 2/.test(error.message),
  );
});

test("non-mutating preflight passes an empty destination with read calls only", async () => {
  const { send, calls } = fakeCdp({
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": () => ({ entries: [] }),
    "Network.getCookies": () => ({ cookies: [] }),
  });
  const result = await preflightSessionImport(send, fixtureBundle());
  assert.equal(result.origins, 2);
  assert.equal(result.existingLocalStorageEntries, 0);
  assert.equal(result.existingSessionStorageEntries, 0);
  assert.equal(result.existingCookies, 0);
  assert.equal(
    calls.some((call) => WRITE_METHODS.has(call.method)),
    false,
  );
  assert.ok(calls.some((call) => call.method === "DOMStorage.getDOMStorageItems"));
  assert.ok(calls.some((call) => call.method === "Network.getCookies"));
});

test("preflight and import refuse a nonempty destination without writing or clearing", async () => {
  const { send, calls } = fakeCdp({
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": (params) =>
      params.storageId.securityOrigin === "https://portal.example.test" &&
      params.storageId.isLocalStorage
        ? { entries: [["existing", "keep-me"]] }
        : { entries: [] },
    "Network.getCookies": () => ({ cookies: [] }),
  });
  await assert.rejects(
    () => preflightSessionImport(send, fixtureBundle()),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "DESTINATION_NOT_EMPTY" &&
      /https:\/\/portal\.example\.test \(localStorage=1/.test(error.message) &&
      /Nothing was written/.test(error.message),
  );
  assert.equal(
    calls.some((call) => WRITE_METHODS.has(call.method)),
    false,
  );
  calls.length = 0;
  await assert.rejects(
    () => importSessionViaCdp(send, fixtureBundle()),
    (error) => error instanceof SessionSyncError && error.code === "DESTINATION_NOT_EMPTY",
  );
  assert.equal(
    calls.some((call) => WRITE_METHODS.has(call.method)),
    false,
    "no write or clear ran",
  );
  assert.ok(calls.some((call) => call.method === "DOMStorage.getDOMStorageItems"));
});

test("preflight refuses a destination with existing cookies for the target origins", async () => {
  const { send, calls } = fakeCdp({
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": () => ({ entries: [] }),
    "Network.getCookies": () => ({
      cookies: [{ name: "existing", value: "keep", domain: "portal.example.test", path: "/" }],
    }),
  });
  await assert.rejects(
    () => preflightSessionImport(send, fixtureBundle()),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "DESTINATION_NOT_EMPTY" &&
      /cookies=1/.test(error.message),
  );
  assert.equal(
    calls.some((call) => WRITE_METHODS.has(call.method)),
    false,
  );
});

test("preflight fails closed when destination state cannot be inspected", async () => {
  const { send, calls } = fakeCdp({
    "DOMStorage.enable": () => ({}),
    "DOMStorage.getDOMStorageItems": () => {
      throw new Error("Target closed");
    },
    "Network.getCookies": () => ({ cookies: [] }),
  });
  await assert.rejects(
    () => preflightSessionImport(send, fixtureBundle()),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "PREFLIGHT_FAILED" &&
      /cannot be verified as empty/.test(error.message),
  );
  assert.equal(
    calls.some((call) => WRITE_METHODS.has(call.method)),
    false,
  );
});

test("incompatible bundle formats are refused before any destination read", async () => {
  const { send, calls } = fakeCdp({});
  await assert.rejects(
    () => preflightSessionImport(send, { ...fixtureBundle(), version: 2 }),
    (error) =>
      error instanceof SessionSyncError &&
      error.code === "UNSUPPORTED_VERSION" &&
      /Unsupported session bundle version: 2/.test(error.message),
  );
  assert.equal(calls.length, 0);
});
