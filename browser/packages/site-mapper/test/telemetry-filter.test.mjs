// Beacons, metrics and fire-and-forget event posts are the page talking to its own analytics.
// They must not become learned operations, capabilities, or noise in the site's API.
import assert from "node:assert/strict";
import test from "node:test";
import { filterExchanges } from "../dist/index.js";
import { isRandomCreateBeaconPath, isTelemetry } from "../dist/filter.js";
import { groupExchanges } from "../dist/infer/operations.js";

let counter = 0;
function exchange(overrides) {
  counter += 1;
  return {
    id: `e${counter}`,
    source: "live",
    startedAt: counter,
    method: "POST",
    url: "https://shop.test/api/x",
    resourceType: "fetch",
    requestHeaders: {},
    status: 200,
    responseHeaders: { "content-type": "application/json" },
    responseMime: "application/json",
    ...overrides,
  };
}

function kept(overrides) {
  return filterExchanges([exchange(overrides)]).kept.length;
}

test("the usual beacon and metrics paths are dropped when they answer nothing", () => {
  for (const path of [
    "/collect",
    "/g/collect",
    "/telemetry",
    "/metrics",
    "/beacon",
    "/analytics",
    "/pixel",
    "/event",
    "/events",
    "/track",
    "/log",
    "/api/v1/log",
    "/gen_204",
  ]) {
    assert.equal(
      kept({ url: `https://shop.test${path}`, status: 204, responseBody: "" }),
      0,
      `${path} is telemetry`,
    );
  }
});

test("a beacon that answers a bare acknowledgement is still telemetry", () => {
  assert.equal(
    kept({
      url: "https://shop.test/api/metrics",
      responseBody: '{"status":"ok","received":true,"ok":true}',
    }),
    0,
  );
});

test("a request sent with navigator.sendBeacon is telemetry wherever it goes", () => {
  assert.equal(
    kept({
      url: "https://shop.test/api/session/close",
      status: 200,
      responseBody: "",
      initiator: {
        type: "script",
        stack: [{ url: "https://shop.test/app.js", functionName: "sendBeacon", line: 1 }],
      },
    }),
    0,
  );
});

test("a write with an event-batch body and nothing to answer is telemetry on any path", () => {
  assert.equal(
    kept({
      url: "https://shop.test/api/v2/ingest",
      status: 204,
      responseBody: "",
      requestBody: JSON.stringify({ batch: [{ event: "view", ts: 1 }], session_id: "s" }),
    }),
    0,
  );
});

test("real endpoints that look similar are kept", () => {
  // An /events path that answers with data.
  assert.equal(
    kept({
      method: "GET",
      url: "https://shop.test/api/events",
      responseBody: JSON.stringify([
        { id: 1, title: "Concert", venue: "Hall A", date: "2026-01-01" },
      ]),
    }),
    1,
  );
  // Creating an event returns the event.
  assert.equal(
    kept({
      url: "https://shop.test/api/events",
      responseBody: JSON.stringify({ id: 9, title: "Concert", venue: "Hall A", starts: "2026" }),
    }),
    1,
  );
  // A delete that answers 204 on a resource path is a real write.
  assert.equal(
    kept({
      method: "DELETE",
      url: "https://shop.test/api/items/5",
      status: 204,
      responseBody: "",
    }),
    1,
  );
});

test("a Sentry envelope on the site's own origin is telemetry, never a write to offer", () => {
  // openlibrary.org: POST /api/82/envelope/ answers {"id": "..."}, so the bare-ack rule missed it
  // and graft_find offered create82Envelope (a write) as the site's first result.
  assert.equal(
    kept({
      url: "https://openlibrary.org/api/82/envelope/",
      requestBody: JSON.stringify({
        sentry_version: 7,
        sentry_key: "b1d2c3",
        sentry_client: "sentry.javascript.react/7.1.0",
      }),
      responseBody: JSON.stringify({ id: "8f14e45fceea167a" }),
    }),
    0,
  );
  // A first-party analytics post with SDK-only fields, on any path, is telemetry too.
  for (const body of [
    JSON.stringify({ writeKey: "wk", batch: [{ event: "view" }] }),
    JSON.stringify({ distinct_id: "u1", event: "$pageview" }),
    JSON.stringify({ anonymousId: "a1", traits: {} }),
  ]) {
    assert.equal(
      kept({ url: "https://shop.test/api/v2/collect", requestBody: body }),
      0,
      `${body} is an SDK post`,
    );
  }
  // A real write keeps its own fields, even under a collector-ish path.
  assert.equal(
    kept({
      url: "https://shop.test/api/orders",
      requestBody: JSON.stringify({ items: [1], total: 42 }),
      responseBody: JSON.stringify({ id: 9, status: "created", total: 42 }),
    }),
    1,
  );
});

test("a real endpoint that answers data on /track or /rum is not mistaken for telemetry", () => {
  assert.equal(
    kept({
      method: "GET",
      url: "https://shop.test/api/track/42",
      responseBody: JSON.stringify({ id: 42, title: "Song", artist: "Band" }),
    }),
    1,
  );
  assert.equal(
    kept({
      url: "https://shop.test/api/track",
      requestBody: JSON.stringify({ title: "Untitled", album: "Live" }),
      responseBody: JSON.stringify({ id: 43, title: "Untitled", album: "Live" }),
    }),
    1,
  );
});

test("LinkedIn-style single-segment random-hash POST beacons are telemetry", () => {
  for (const segment of ["createMjlkwOFyb0Pg", "createTapiZovBqPqym2Gi"]) {
    assert.equal(isRandomCreateBeaconPath(`/${segment}`), true, segment);
    // Fire-and-forget answers (204 / bare ack / empty) on the beacon path: dropped.
    assert.equal(
      kept({ url: `https://www.linkedin.com/${segment}`, status: 204, responseBody: "" }),
      0,
      `${segment} 204 is telemetry`,
    );
    assert.equal(
      kept({ url: `https://www.linkedin.com/${segment}`, responseBody: "{}" }),
      0,
      `${segment} ack is telemetry`,
    );
    const url = new URL(`https://www.linkedin.com/${segment}`);
    assert.equal(
      isTelemetry(
        exchange({ url: url.href, responseBody: "", requestBody: '{"events":[{"event":"view"}]}' }),
        url,
      ),
      true,
      `${segment} event body is telemetry`,
    );
  }
  // The pattern alone is not enough at capture time: a beacon-shaped path that ANSWERS with
  // real data and carries a real body is kept like any other endpoint.
  assert.equal(
    kept({
      url: "https://www.linkedin.com/createMjlkwOFyb0Pg",
      requestBody: JSON.stringify({ title: "Kept if this is real" }),
      responseBody: JSON.stringify({ id: 5, title: "A real created thing", status: "created" }),
    }),
    1,
  );
});

test("human create endpoints and multi-segment paths are never random-hash beacons", () => {
  for (const path of [
    "/createOrder",
    "/createItem42",
    "/create",
    "/api/createMjlkwOFyb0Pg",
    "/createMjlkwOFyb0Pg/extra",
    "/createmjlkw0fyb0pg",
    "/createMJLK1234567890",
  ]) {
    assert.equal(isRandomCreateBeaconPath(path), false, path);
  }
  assert.equal(
    kept({
      url: "https://shop.test/api/orders",
      requestBody: JSON.stringify({ items: [1], total: 42 }),
      responseBody: JSON.stringify({ id: 9, status: "created", total: 42 }),
    }),
    1,
  );
  // A real single-segment create that returns its resource.
  assert.equal(
    kept({
      url: "https://shop.test/createItem42",
      requestBody: JSON.stringify({ name: "Widget" }),
      responseBody: JSON.stringify({ id: 3, name: "Widget", price: 12 }),
    }),
    1,
  );
});

test("failed responses, error payloads and bot walls are not observed as eligible reads", () => {
  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    const result = filterExchanges([
      exchange({
        method: "GET",
        url: "https://shop.test/api/items",
        status,
        responseBody: JSON.stringify({ items: [{ id: 1 }] }),
      }),
    ]);
    assert.equal(result.kept.length, 0, `HTTP ${status} is not a successful observation`);
    assert.match(result.noise[0]?.reason ?? "", new RegExp(`HTTP ${status}`));
  }
  const errorPayload = filterExchanges([
    exchange({
      method: "GET",
      url: "https://shop.test/api/items",
      responseBody: JSON.stringify({ ok: false, error: "rate limited" }),
    }),
  ]);
  assert.equal(errorPayload.kept.length, 0);
  assert.match(errorPayload.noise[0]?.reason ?? "", /error payload/);
  const wall = filterExchanges([
    exchange({
      method: "GET",
      url: "https://shop.test/api/items",
      responseBody: "<html><title>Just a moment...</title><body>challenge-platform</body></html>",
      mime: "text/html",
    }),
  ]);
  assert.equal(wall.kept.length, 0);
  assert.match(wall.noise[0]?.reason ?? "", /bot wall page/);
  assert.equal(
    kept({
      method: "GET",
      url: "https://shop.test/api/items",
      responseBody: JSON.stringify({ items: [{ id: 1 }] }),
    }),
    1,
    "a normal data answer is still kept",
  );
});

test("beacons that reach grouping by another route never become operations", () => {
  const beacon = exchange({
    url: "https://shop.test/api/collect",
    status: 204,
    responseBody: "",
  });
  const real = exchange({
    method: "GET",
    url: "https://shop.test/api/items",
    responseBody: JSON.stringify([{ id: 1, name: "Widget", price: 12 }]),
  });
  const { groups } = groupExchanges([
    { exchange: beacon, category: "api" },
    { exchange: real, category: "api" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].template, "/api/items");
});
