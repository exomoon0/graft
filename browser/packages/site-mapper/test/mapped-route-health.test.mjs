import assert from "node:assert/strict";
import test from "node:test";
import { mappedRouteHealth } from "../dist/drift-guard.js";
import { sampleParams } from "../dist/health.js";
import { buildRequest } from "../dist/runtime/request.js";

test("a verified 410 on the recorded read is stale; other failures do not retire it", () => {
  const recorded = "https://example.test/api/items?limit=5";
  assert.equal(mappedRouteHealth(recorded, recorded, 410), "stale");
  assert.equal(mappedRouteHealth(recorded, "https://example.test/api/item", 410), undefined);
  for (const status of [401, 404, 429, 500, 503])
    assert.equal(mappedRouteHealth(recorded, recorded, status), undefined);
  assert.equal(mappedRouteHealth(recorded, undefined, 410), undefined);
});
test("a changed origin always requires review rather than being promoted as healthy", () => {
  assert.equal(
    mappedRouteHealth("https://example.test/api", "https://other.test/api", 200),
    "origin-changed",
  );
  assert.equal(mappedRouteHealth("not a URL", "https://other.test/api", 200), undefined);
});

function sampleOperation(overrides = {}) {
  return {
    id: "search",
    method: "POST",
    origin: "https://shop.test",
    path: "/api/search",
    kind: "rest",
    role: "read",
    params: [],
    responses: {},
    dependencies: [],
    security: [],
    confidence: 1,
    bucket: "high",
    flags: [],
    sampleCount: 1,
    sources: [],
    pageUrls: [],
    requestBody: {
      mime: "application/json",
      schema: { type: "object", properties: { q: { type: "string" }, limit: { type: "integer" } } },
    },
    samples: [
      {
        url: "https://shop.test/api/search?q=lamp",
        method: "POST",
        status: 200,
        requestBody: JSON.stringify({ q: "lamp", limit: 10 }),
      },
    ],
    ...overrides,
  };
}

test("health probes replay the recorded request body and query parameters", () => {
  const operation = sampleOperation();
  const request = buildRequest(operation, sampleParams(operation)).request;
  assert.equal(new URL(request.url).searchParams.get("q"), "lamp");
  assert.deepEqual(JSON.parse(request.body), { q: "lamp", limit: 10 });
});

test("health probes replay GraphQL variables from body and GET query", () => {
  const bodyOperation = sampleOperation({
    kind: "graphql",
    graphql: { variablesPath: "body:/variables", variables: [] },
    requestBody: {
      mime: "application/json",
      schema: { type: "object", properties: { variables: { type: "object" } } },
    },
    samples: [
      {
        url: "https://shop.test/graphql",
        method: "POST",
        status: 200,
        requestBody: JSON.stringify({
          query: "query Search($q: String!) { search(q: $q) { id } }",
          operationName: "Search",
          variables: { q: "lamp" },
        }),
      },
    ],
  });
  const bodyRequest = buildRequest(bodyOperation, sampleParams(bodyOperation)).request;
  assert.deepEqual(JSON.parse(bodyRequest.body).variables, { q: "lamp" });

  const getOperation = sampleOperation({
    method: "GET",
    path: "/graphql",
    kind: "graphql",
    graphql: { variablesPath: "query:variables", variables: [] },
    requestBody: undefined,
    samples: [
      {
        url:
          "https://shop.test/graphql?operationName=Search&variables=" +
          encodeURIComponent(JSON.stringify({ q: "tea" })),
        method: "GET",
        status: 200,
      },
    ],
  });
  const getRequest = buildRequest(getOperation, sampleParams(getOperation)).request;
  const variables = JSON.parse(new URL(getRequest.url).searchParams.get("variables") ?? "{}");
  assert.deepEqual(variables, { q: "tea" });
});
