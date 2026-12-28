import assert from "node:assert/strict";
import test from "node:test";
import {
  REPLAY_OUTCOME_CODES,
  SignedOut,
  SiteClient,
  SoftError,
  assertWriteRetryAllowed,
  attachReplayCode,
  canRetryWrite,
  classifyReplayError,
  replayOutcomeFromWriteVerdict,
} from "../dist/runtime/index.js";

test("all standardized replay outcome codes are exposed", () => {
  assert.deepEqual(REPLAY_OUTCOME_CODES, [
    "session_required",
    "auth_expired",
    "drifted",
    "request_signed",
    "address_refused",
    "outcome_unknown",
    "write_applied",
  ]);
});

test("classifyReplayError distinguishes session_required, auth_expired, request_signed, drifted, address_refused", () => {
  const signedOut = new SignedOut("op", { status: 401, headers: {}, text: "unauth" });
  assert.equal(classifyReplayError(signedOut, { hasSession: false }), "session_required");
  assert.equal(classifyReplayError(signedOut, { hasSession: true }), "auth_expired");
  assert.equal(classifyReplayError(signedOut, { isSigned: true }), "request_signed");

  const loginSoft = new SoftError(
    "op",
    { status: 200, headers: {}, text: "login" },
    "the call landed on the sign-in page at /login with HTTP 200",
  );
  assert.equal(classifyReplayError(loginSoft, { hasSession: false }), "session_required");
  assert.equal(classifyReplayError(loginSoft, { hasSession: true }), "auth_expired");

  const driftSoft = new SoftError(
    "op",
    { status: 200, headers: {}, json: { ok: false } },
    "the response carries ok: false",
  );
  assert.equal(classifyReplayError(driftSoft), "drifted");

  assert.equal(
    classifyReplayError(new Error("PRIVATE_NETWORK: private target refused")),
    "address_refused",
  );
});

test("blind write retries are refused on outcome_unknown and write_applied", () => {
  assert.equal(replayOutcomeFromWriteVerdict("done"), "write_applied");
  assert.equal(replayOutcomeFromWriteVerdict("unknown"), "outcome_unknown");
  assert.equal(replayOutcomeFromWriteVerdict("not_done"), undefined);

  assert.equal(canRetryWrite("outcome_unknown"), false);
  assert.equal(canRetryWrite("write_applied"), false);
  assert.equal(canRetryWrite("auth_expired"), true);
  assert.equal(canRetryWrite(undefined), true);

  assert.throws(
    () => assertWriteRetryAllowed("outcome_unknown", "createOrder"),
    (err) => err.replayCode === "outcome_unknown" && /Refusing blind write retry/.test(err.message),
  );
  assert.throws(
    () => assertWriteRetryAllowed("write_applied", "createOrder"),
    (err) => err.replayCode === "write_applied" && /Refusing blind write retry/.test(err.message),
  );
  assert.doesNotThrow(() => assertWriteRetryAllowed(undefined, "createOrder"));
});

test("attachReplayCode preserves Error class and message", () => {
  const err = new Error("original message");
  attachReplayCode(err, "drifted");
  assert.equal(err.message, "original message");
  assert.equal(err.replayCode, "drifted");
});

test("SiteClient.call attaches replayCode on cold session_required, stale auth_expired, signed request_signed, and drifted", async () => {
  const baseOp = {
    id: "getItems",
    origin: "https://example.test",
    method: "GET",
    path: "/api/items",
    kind: "rest",
    role: "read",
    params: [],
    dependencies: [],
    responses: { 200: { mime: "application/json", schema: { type: "object" } } },
    samples: [],
    security: [],
    auth: { kind: "none" },
    confidence: 1,
    calls: 1,
  };
  const makeModel = (op = baseOp) => ({
    site: "example.test",
    version: 1,
    updatedAt: "2026-12-28T00:00:00.000Z",
    origins: ["https://example.test"],
    operations: [op],
    pages: [],
    channels: [],
    security: [],
  });
  const makeTransport = (response) => ({
    name: "direct",
    available: () => true,
    send: async () => response,
  });

  const coldClient = new SiteClient(makeModel(), {
    transport: "direct",
    transports: { direct: makeTransport({ status: 401, headers: {}, text: "no auth" }) },
  });
  await assert.rejects(
    () => coldClient.call("getItems", {}, { pace: false }),
    (err) => err.replayCode === "session_required",
  );

  const staleClient = new SiteClient(makeModel(), {
    transport: "direct",
    session: {
      site: "example.test",
      capturedAt: "2026-12-28T00:00:00.000Z",
      cookies: [{ name: "sid", value: "abc", domain: "example.test", path: "/" }],
      headers: {},
    },
    transports: { direct: makeTransport({ status: 401, headers: {}, text: "expired" }) },
  });
  await assert.rejects(
    () => staleClient.call("getItems", {}, { pace: false }),
    (err) => err.replayCode === "auth_expired",
  );

  const signedClient = new SiteClient(
    makeModel({ ...baseOp, signing: { headers: ["x-signature"], query: [] } }),
    {
      transport: "direct",
      transports: { direct: makeTransport({ status: 403, headers: {}, text: "bad sig" }) },
    },
  );
  await assert.rejects(
    () => signedClient.call("getItems", {}, { pace: false }),
    (err) => err.replayCode === "request_signed",
  );

  const driftClient = new SiteClient(makeModel(), {
    transport: "direct",
    transports: { direct: makeTransport({ status: 200, headers: {}, json: { ok: false } }) },
  });
  await assert.rejects(
    () => driftClient.call("getItems", {}, { pace: false }),
    (err) => err.replayCode === "drifted",
  );
});
