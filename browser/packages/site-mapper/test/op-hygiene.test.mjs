import assert from "node:assert/strict";
import test from "node:test";
import {
  isAccountOperation,
  isTelemetryOperation,
  offeredOperations,
  withoutHandles,
} from "../dist/op-hygiene.js";
import { operationEffect } from "../dist/effect.js";
import { operationName } from "../dist/infer/operations.js";
import { isTelemetry } from "../dist/filter.js";

const op = (id, path, role = "read", method = "GET") => ({ id, path, role, method });

test("telemetry endpoints already captured are not offered as callable operations", () => {
  const sentry = {
    id: "create82Envelope",
    method: "POST",
    path: "/api/82/envelope/",
    role: "action",
    params: [
      { name: "sentry_version", in: "body" },
      { name: "sentry_key", in: "body" },
      { name: "sentry_client", in: "body" },
    ],
  };
  assert.equal(isTelemetryOperation(sentry), true);
  // A path that only carries an SDK's envelope is enough, even without its params.
  assert.equal(isTelemetryOperation({ id: "postEnvelope", path: "/api/9/envelope/" }), true);
  assert.equal(isTelemetryOperation({ id: "getRum", path: "/rum" }), true);
  const offered = offeredOperations([
    sentry,
    { id: "getPartialsHomeGenreJson", method: "GET", path: "/partials/HomeGenre.json" },
  ]);
  assert.deepEqual(
    offered.map((item) => item.id),
    ["getPartialsHomeGenreJson"],
  );
  // A real envelope-shaped write with no SDK evidence stays: a mail app's own envelopes.
  assert.equal(isTelemetryOperation({ id: "createEnvelope", path: "/api/envelopes" }), false);
  // LinkedIn's single-segment random-hash beacons, already captured as operations, are not
  // offered either — while a human create endpoint on the same shape stays.
  assert.equal(
    isTelemetryOperation({
      id: "createMjlkwOFyb0Pg",
      method: "POST",
      path: "/createMjlkwOFyb0Pg",
      role: "action",
    }),
    true,
  );
  assert.equal(
    isTelemetryOperation({
      id: "createTapiZovBqPqym2Gi",
      method: "POST",
      path: "/createTapiZovBqPqym2Gi",
      role: "action",
    }),
    true,
  );
  assert.equal(
    isTelemetryOperation({
      id: "createOrder",
      method: "POST",
      path: "/createOrder",
      role: "action",
    }),
    false,
  );
  const offeredBeacons = offeredOperations([
    { id: "createMjlkwOFyb0Pg", method: "POST", path: "/createMjlkwOFyb0Pg", role: "action" },
    { id: "createOrder", method: "POST", path: "/createOrder", role: "action" },
  ]);
  assert.deepEqual(
    offeredBeacons.map((item) => item.id),
    ["createOrder"],
  );
});

test("token plumbing and account changes are not offered as reads", () => {
  assert.equal(isAccountOperation(op("realtimeToken", "/api/v1/realtime/token", "auth")), true);
  assert.equal(
    isAccountOperation(op("updateUsername", "/svc/update-username", "action", "POST")),
    true,
  );
  assert.equal(
    isAccountOperation(op("generatedUsernames", "/svc/shreddit/graphql", "action", "POST")),
    true,
  );
  assert.equal(isAccountOperation(op("getSubscriptionsPageV2", "/api/v1/subscriptions")), false);
  const offered = offeredOperations([
    op("realtimeToken", "/api/v1/realtime/token", "auth"),
    op("listPosts", "/r/top.json"),
  ]);
  assert.deepEqual(
    offered.map((item) => item.id),
    ["listPosts"],
  );
  assert.equal(operationEffect(op("realtimeToken", "/api/v1/realtime/token", "auth")), "write");
});

test("a signed-in handle never becomes part of an operation name", () => {
  assert.deepEqual(withoutHandles(["api", "v1", "user", "graftaeon", "public_profile"]), [
    "api",
    "v1",
    "user",
    "user",
    "public_profile",
  ]);
  const name = operationName({
    ...op("x", "/api/v1/user/graftaeon/public_profile"),
    origin: "https://substack.com",
    params: [],
    responses: {},
  });
  assert.equal(name, "getUserPublicProfile");
  assert.equal(withoutHandles(["@graftaeon", "posts"])[0], "user");
});

test("Microsoft OneCollector telemetry is dropped", () => {
  const url = new URL("https://browser.events.data.microsoft.com/OneCollector/1.0/");
  const exchange = {
    method: "POST",
    url: url.href,
    status: 200,
    requestHeaders: {},
    responseHeaders: {},
    responseBody: "{}",
  };
  assert.equal(isTelemetry(exchange, url), true);
});

test("captcha tokens, registration checks, onboarding and self-reports are not offered", () => {
  const ops = [
    { id: "createCaptchaToken", path: "/svc/shreddit/graphql", role: "action" },
    {
      id: "continuePost",
      path: "/svc/shreddit/graphql",
      role: "action",
      match: { field: { in: "body", name: "operation", value: "IsUsernameValidForRegistration" } },
    },
    { id: "continuePost3", path: "/svc/shreddit/partial/P9NNss/onboarding-flow", role: "action" },
    { id: "createShredditClientErrors", path: "/svc/shreddit/client-errors", role: "action" },
    { id: "continue", path: "/svc/shreddit/events", role: "action" },
    { id: "listFeed", path: "/svc/shreddit/feeds/home", role: "read" },
  ];
  assert.deepEqual(
    offeredOperations(ops).map((op) => op.id),
    ["listFeed"],
  );
});
