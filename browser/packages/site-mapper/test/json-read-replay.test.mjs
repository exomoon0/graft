import assert from "node:assert/strict";
import test from "node:test";
import {
  BadRequest,
  InvalidRequestBody,
  buildRequest,
  errorKind,
  siteMapper,
} from "../dist/index.js";
import { finishRead } from "../dist/runtime/errors.js";
import { SET } from "../dist/runtime/request.js";

function catalogSearchOp(extra = {}) {
  return {
    id: "catalogSearch",
    method: "POST",
    origin: "https://catalog.example",
    path: "/api/v2/search",
    kind: "rest",
    role: "read",
    params: [],
    requestBody: {
      mime: "application/json",
      schema: {
        type: "object",
        required: ["searchParameters", "components"],
        properties: {
          searchParameters: {
            type: "object",
            required: ["input", "type"],
            properties: {
              input: { type: "string" },
              type: { type: "string", enum: ["QUERY", "CATEGORY"] },
            },
          },
          components: {
            type: "array",
            items: {
              type: "object",
              required: ["component"],
              properties: {
                component: { type: "string" },
                columns: { type: "integer" },
                window: {
                  type: "object",
                  properties: {
                    offset: { type: "integer" },
                    size: { type: "integer" },
                  },
                },
              },
            },
          },
          filters: { type: "array" },
        },
      },
      constants: { locale: "en-US" },
    },
    samples: [
      {
        url: "https://catalog.example/api/v2/search",
        method: "POST",
        status: 200,
        requestHeaders: { "content-type": "application/json" },
        requestBody: JSON.stringify({
          searchParameters: { input: "chair", type: "QUERY" },
          components: [
            {
              component: "PRIMARY_AREA",
              columns: 4,
              window: { offset: 0, size: 24 },
              sessionToken: "sess-secret-1",
            },
            {
              csrfToken: "only-secret-entry",
            },
          ],
          filters: [],
          facets: {},
          locale: "fr-FR",
          authorization: "Bearer live-secret-token",
          authJwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123",
          apiKey: "k_test_12345",
          userEmail: "person@example.com",
          requestId: "req-999",
          sealed: "graft-sealed:abc123def456",
          redacted: "<redacted>",
          minted: "a9B8c7D6e5F4g3H2i1J0k9L8m7N6o5P4q3R2",
        }),
      },
    ],
    dependencies: [],
    responses: { 200: { mime: "application/json" } },
    security: [],
    confidence: 1,
    bucket: "high",
    flags: [],
    sampleCount: 1,
    sources: [],
    pageUrls: [],
    ...extra,
  };
}

function makeModel(op) {
  return {
    version: 1,
    site: "catalog.example",
    title: "Catalog",
    generatedAt: new Date().toISOString(),
    origins: ["https://catalog.example"],
    security: [],
    operations: [op],
    pages: [],
    channels: [],
    components: {},
    noise: [],
    stats: { exchanges: 1, kept: 1, captures: [] },
  };
}

test("JSON read seeds safe nested objects/arrays and strips secrets/transient fields", () => {
  const op = catalogSearchOp();
  const originalSample = op.samples[0].requestBody;
  const { request, bodyIssues } = buildRequest(op, {
    searchParameters: { input: "desk" },
  });
  assert.equal(bodyIssues, undefined);
  const sent = JSON.parse(request.body);
  assert.deepEqual(sent, {
    searchParameters: { input: "desk", type: "QUERY" },
    components: [
      {
        component: "PRIMARY_AREA",
        columns: 4,
        window: { offset: 0, size: 24 },
      },
    ],
    filters: [],
    facets: {},
    locale: "en-US",
  });
  assert.equal(op.samples[0].requestBody, originalSample, "captured sample is never mutated");
});

test("dotted overrides and $set paths update nested fields and array indices", () => {
  const op = catalogSearchOp();
  const dotted = JSON.parse(
    buildRequest(op, {
      "searchParameters.input": "lamp",
      "components.0.window.size": 12,
    }).request.body,
  );
  assert.equal(dotted.searchParameters.input, "lamp");
  assert.equal(dotted.searchParameters.type, "QUERY");
  assert.equal(dotted.components[0].window.size, 12);
  assert.equal(dotted.components[0].window.offset, 0);
  assert.equal("searchParameters.input" in dotted, false);

  const bySetPointer = JSON.parse(
    buildRequest(op, {
      [SET]: { "body:/searchParameters/input": "sofa" },
    }).request.body,
  );
  assert.equal(bySetPointer.searchParameters.input, "sofa");
  assert.equal(bySetPointer.searchParameters.type, "QUERY");

  const bySetDotted = JSON.parse(
    buildRequest(op, {
      [SET]: { "body:searchParameters.input": "table" },
    }).request.body,
  );
  assert.equal(bySetDotted.searchParameters.input, "table");
  assert.equal(bySetDotted.components[0].component, "PRIMARY_AREA");
});

test("explicit array override replaces the seeded array and body param deep-merges", () => {
  const op = catalogSearchOp();
  const sent = JSON.parse(
    buildRequest(op, {
      body: { searchParameters: { input: "rug" } },
      components: [{ component: "SECONDARY_PANEL" }],
    }).request.body,
  );
  assert.deepEqual(sent.searchParameters, { input: "rug", type: "QUERY" });
  assert.deepEqual(sent.components, [{ component: "SECONDARY_PANEL" }]);
});

test("generic non-IKEA schema reports missing required fields and type errors before network", async () => {
  const op = {
    id: "findBooks",
    method: "POST",
    origin: "https://catalog.example",
    path: "/books/search",
    kind: "rest",
    role: "read",
    params: [],
    requestBody: {
      mime: "application/json",
      schema: {
        type: "object",
        required: ["query", "facets"],
        properties: {
          query: {
            type: "object",
            required: ["text", "limit"],
            properties: {
              text: { type: "string" },
              limit: { type: "integer" },
            },
          },
          facets: { type: "array" },
        },
      },
    },
    samples: [],
    dependencies: [],
    responses: { 200: { mime: "application/json" } },
    security: [],
    confidence: 1,
    bucket: "high",
    flags: [],
    sampleCount: 0,
    sources: [],
    pageUrls: [],
  };
  let calls = 0;
  const api = await siteMapper("catalog.example", {
    model: makeModel(op),
    transport: "direct",
    session: false,
    transports: {
      direct: {
        name: "direct",
        send: async () => {
          calls++;
          return { status: 200, headers: {}, json: { ok: true } };
        },
      },
    },
  });
  let caught;
  try {
    await api.call("findBooks", { query: { text: 123 } });
  } catch (error) {
    caught = error;
  }
  assert.equal(calls, 0, "must fail before network");
  assert.ok(caught instanceof InvalidRequestBody);
  assert.equal(errorKind(caught), "missing-input");
  assert.match(caught.message, /Missing required body fields: facets, query\.limit/);
  assert.match(caught.message, /Type errors: query\.text: expected string, got integer/);
  assert.match(caught.message, /Available body schema fields:.*query\.text \(string, required\)/);
});

test("HTTP 400 BadRequest includes body schema fields and errors when body is passed", () => {
  const op = catalogSearchOp();
  let caught;
  try {
    finishRead(
      "catalogSearch",
      { status: 400, headers: {}, json: { message: "Invalid search request body" } },
      undefined,
      { operation: op, params: { body: { searchParameters: { input: 42 } } } },
    );
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BadRequest);
  assert.match(caught.message, /Body schema fields:.*searchParameters\.input \(string, required\)/);
  assert.match(caught.message, /Missing required body fields: components, searchParameters\.type/);
  assert.match(
    caught.message,
    /Body type errors: searchParameters\.input: expected string, got integer/,
  );
});

test("write operations do not seed captured samples or alter write semantics", () => {
  const writeOp = catalogSearchOp({
    id: "createOrder",
    role: "action",
    path: "/api/orders",
  });
  const { request, bodyIssues } = buildRequest(writeOp, {
    "searchParameters.input": "item",
  });
  assert.equal(bodyIssues, undefined);
  assert.deepEqual(JSON.parse(request.body), {
    locale: "en-US",
    "searchParameters.input": "item",
  });
});

test("stripped required secret field is never replayed and triggers validation error", () => {
  const op = {
    id: "secureLookup",
    method: "POST",
    origin: "https://catalog.example",
    path: "/api/lookup",
    kind: "rest",
    role: "read",
    params: [],
    requestBody: {
      mime: "application/json",
      schema: {
        type: "object",
        required: ["query", "apiKey"],
        properties: {
          query: { type: "string" },
          apiKey: { type: "string" },
        },
      },
    },
    samples: [
      {
        url: "https://catalog.example/api/lookup",
        method: "POST",
        status: 200,
        requestHeaders: { "content-type": "application/json" },
        requestBody: JSON.stringify({ query: "widget", apiKey: "secret-never-replay" }),
      },
    ],
    dependencies: [],
    responses: { 200: { mime: "application/json" } },
    security: [],
    confidence: 1,
    bucket: "high",
    flags: [],
    sampleCount: 1,
    sources: [],
    pageUrls: [],
  };
  const { request, bodyIssues } = buildRequest(op, { query: "gadget" });
  assert.deepEqual(JSON.parse(request.body), { query: "gadget" });
  assert.ok(bodyIssues);
  assert.deepEqual(bodyIssues.missingRequired, ["apiKey"]);
});

test("prototype-pollution keys in dotted overrides and $set are ignored", () => {
  const op = catalogSearchOp();
  const sent = JSON.parse(
    buildRequest(op, {
      "__proto__.polluted": true,
      "constructor.prototype.polluted": true,
      [SET]: { "body:/__proto__/polluted": true },
    }).request.body,
  );
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(sent, "__proto__"), false);
});
