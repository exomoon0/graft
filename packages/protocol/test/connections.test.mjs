import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTION_STALE_MS,
  ConnectionEntrySchema,
  assertNoConnectionSecrets,
  deriveConnectionState,
  normalizeConnectionSite,
  sanitizeConnectionOrigin,
  stripConnectionSecrets,
} from "../dist/index.js";

test("sanitizeConnectionOrigin strips userinfo, path, query, hash and rejects bad schemes", () => {
  assert.equal(
    sanitizeConnectionOrigin("https://alice:hunter2@x.com/home?token=secret123#frag"),
    "https://x.com",
  );
  assert.equal(
    sanitizeConnectionOrigin("http://localhost:8080/login?code=9999"),
    "http://localhost:8080",
  );
  assert.equal(sanitizeConnectionOrigin("github.com."), "https://github.com");
  assert.equal(sanitizeConnectionOrigin("javascript:alert(1)"), undefined);
  assert.equal(sanitizeConnectionOrigin("file:///etc/passwd"), undefined);
  assert.equal(sanitizeConnectionOrigin("*.example.com"), undefined);
  assert.equal(
    normalizeConnectionSite("https://user:pass@App.Example.COM/p?a=1"),
    "app.example.com",
  );
});

test("deriveConnectionState distinguishes confirmed, stale, unknown and signed_out", () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  const fresh = new Date(now - 60_000).toISOString();
  const stale = new Date(now - CONNECTION_STALE_MS - 1000).toISOString();
  const future = new Date(now + 120_000).toISOString();

  assert.equal(
    deriveConnectionState({ signedIn: true, account: "@alice", verifiedAt: fresh, now }).state,
    "confirmed",
  );
  assert.equal(
    deriveConnectionState({ signedIn: true, account: "@alice", verifiedAt: stale, now }).state,
    "stale",
  );
  assert.equal(
    deriveConnectionState({ signedIn: false, account: "@alice", verifiedAt: fresh, now }).state,
    "signed_out",
  );
  assert.equal(
    deriveConnectionState({ signedIn: "unknown", account: "@alice", verifiedAt: fresh, now }).state,
    "unknown",
  );
  assert.equal(
    deriveConnectionState({ signedIn: true, account: undefined, verifiedAt: fresh, now }).state,
    "unknown",
  );
  assert.equal(
    deriveConnectionState({
      signedIn: true,
      account: "@bob",
      expectedAccount: "@alice",
      verifiedAt: fresh,
      now,
    }).state,
    "unknown",
  );
  assert.equal(
    deriveConnectionState({ signedIn: true, account: "@alice", verifiedAt: future, now }).state,
    "unknown",
  );
  assert.equal(
    deriveConnectionState({ signedIn: true, account: "@alice", verifiedAt: "not-a-date", now })
      .state,
    "unknown",
  );
});

test("ConnectionEntrySchema is strict and rejects password/cookie/token fields", () => {
  const base = {
    id: "https://x.com|work",
    site: "x.com",
    origin: "https://x.com",
    profile: "work",
    account: "@alice",
    state: "confirmed",
    verifiedAt: "2027-01-02T11:59:00.000Z",
    operations: [{ id: "timeline.read", effect: "read", grantedTo: ["agent-a"] }],
    patches: [],
    watchers: [],
    principals: ["agent-a"],
    grantIds: ["g1"],
  };
  assert.equal(ConnectionEntrySchema.safeParse(base).success, true);
  assert.equal(ConnectionEntrySchema.safeParse({ ...base, password: "secret" }).success, false);
  assert.equal(ConnectionEntrySchema.safeParse({ ...base, cookie: "sid=abc" }).success, false);
  assert.equal(ConnectionEntrySchema.safeParse({ ...base, bearerToken: "xyz" }).success, false);
});

test("stripConnectionSecrets drops secret keys and assertNoConnectionSecrets catches leaks", () => {
  const raw = {
    site: "example.com",
    password: "super-secret-password",
    cookie: "session=abcdef123456",
    accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature12345",
    nested: { authorization: "Bearer abcdefghijklmnop", note: "ok" },
  };
  const stripped = stripConnectionSecrets(raw);
  assert.deepEqual(stripped, { site: "example.com", nested: { note: "ok" } });
  assert.equal(assertNoConnectionSecrets(stripped), undefined);

  assert.throws(() => assertNoConnectionSecrets({ password: "x" }), /CONNECTION_SECRET_LEAK/);
  assert.throws(() => assertNoConnectionSecrets({ cookie: "sid=1" }), /CONNECTION_SECRET_LEAK/);
  assert.throws(
    () => assertNoConnectionSecrets('<input type="password" name="pw">'),
    /CONNECTION_SECRET_LEAK/,
  );
  assert.throws(
    () => assertNoConnectionSecrets("Cookie: sessionid=1234567890"),
    /CONNECTION_SECRET_LEAK/,
  );
  assert.throws(
    () => assertNoConnectionSecrets("Authorization: Bearer abcdefghijklmnop"),
    /CONNECTION_SECRET_LEAK/,
  );
});
