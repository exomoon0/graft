import assert from "node:assert/strict";
import test from "node:test";
import { suggestPassiveReadApis } from "../dist/passive-suggest.js";

const cleanExchange = (overrides = {}) => ({
  method: "GET",
  url: "https://shop.example/api/search?q=coffee",
  status: 200,
  requestHeaders: { accept: "application/json" },
  responseHeaders: { "content-type": "application/json; charset=utf-8" },
  json: { query: "coffee", results: [{ id: 1, name: "Roast Coffee" }] },
  ...overrides,
});

test("passive suggester is strictly opt-in", () => {
  const input = {
    origin: "https://shop.example",
    typedParams: ["coffee"],
    exchanges: [cleanExchange()],
  };
  assert.deepEqual(suggestPassiveReadApis(input), {
    enabled: false,
    suggestions: [],
    droppedReason: "disabled",
  });
  assert.deepEqual(suggestPassiveReadApis(input, { enabled: false }), {
    enabled: false,
    suggestions: [],
    droppedReason: "disabled",
  });
});

test("proposes anonymous read-only JSON GET operation with provenance auto and no raw value", () => {
  const result = suggestPassiveReadApis(
    {
      origin: "https://shop.example",
      typedParams: ["coffee"],
      exchanges: [
        cleanExchange(),
        cleanExchange({
          url: "https://shop.example/api/items/coffee",
          json: { slug: "coffee", title: "Coffee Beans" },
        }),
      ],
    },
    { enabled: true },
  );
  assert.equal(result.enabled, true);
  assert.equal(result.droppedReason, undefined);
  assert.equal(result.suggestions.length, 2);

  const [queryOp, pathOp] = result.suggestions;
  assert.equal(queryOp.provenance, "auto");
  assert.equal(queryOp.method, "GET");
  assert.equal(queryOp.path, "/api/search");
  assert.equal(queryOp.paramIn, "query");
  assert.equal(queryOp.paramName, "q");
  assert.equal(queryOp.sampleParamLength, 6);
  assert.ok(!JSON.stringify(queryOp).includes("coffee"));

  assert.equal(pathOp.provenance, "auto");
  assert.equal(pathOp.path, "/api/items/{id}");
  assert.equal(pathOp.paramIn, "path");
});

test("drops entire session touching cookies, auth, passwords, secret headers, or soft failures", () => {
  const cases = [
    {
      name: "hasCookies flag",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        hasCookies: true,
        exchanges: [cleanExchange()],
      },
      reason: "session_has_cookies",
    },
    {
      name: "cookie request header",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [cleanExchange({ requestHeaders: { cookie: "sid=123" } })],
      },
      reason: "session_has_cookies",
    },
    {
      name: "set-cookie response header",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [
          cleanExchange({
            responseHeaders: { "content-type": "application/json", "set-cookie": "sid=123" },
          }),
        ],
      },
      reason: "session_has_cookies",
    },
    {
      name: "authenticated flag",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        authenticated: true,
        exchanges: [cleanExchange()],
      },
      reason: "session_not_anonymous",
    },
    {
      name: "touchedPassword flag",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        touchedPassword: true,
        exchanges: [cleanExchange()],
      },
      reason: "session_touched_password",
    },
    {
      name: "password field in body",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [cleanExchange({ requestBody: '{"password":"secret"}' })],
      },
      reason: "session_touched_password",
    },
    {
      name: "authorization header",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [cleanExchange({ requestHeaders: { authorization: "Bearer tok" } })],
      },
      reason: "session_has_secret_header",
    },
    {
      name: "x-api-key header",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [cleanExchange({ requestHeaders: { "x-api-key": "k" } })],
      },
      reason: "session_has_secret_header",
    },
    {
      name: "soft-failure envelope ok:false",
      input: {
        origin: "https://shop.example",
        typedParams: ["coffee"],
        exchanges: [cleanExchange({ json: { ok: false, error: "denied" } })],
      },
      reason: "session_has_soft_failure",
    },
  ];
  for (const tc of cases) {
    const res = suggestPassiveReadApis(tc.input, { enabled: true });
    assert.equal(res.suggestions.length, 0, tc.name);
    assert.equal(res.droppedReason, tc.reason, tc.name);
  }
});

test("ignores short, non-slot-safe, third-party, POST, and non-JSON exchanges", () => {
  const res = suggestPassiveReadApis(
    {
      origin: "https://shop.example",
      typedParams: ["ab", "../etc/passwd", "coffee"],
      exchanges: [
        cleanExchange({ url: "https://shop.example/api/s?q=ab", json: { q: "ab" } }),
        cleanExchange({ url: "https://thirdparty.other/api/s?q=coffee" }),
        cleanExchange({ method: "POST" }),
        cleanExchange({ responseHeaders: { "content-type": "text/html" } }),
        cleanExchange({ json: { unrelated: true } }),
      ],
    },
    { enabled: true },
  );
  assert.equal(res.suggestions.length, 0);
  assert.equal(res.droppedReason, undefined);
});
