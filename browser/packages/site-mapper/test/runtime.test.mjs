import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import {
  buildSiteModel,
  parseCapture,
  siteMapper,
  PageTransport,
  DirectTransport,
  MissingParams,
  useBrowser,
  watch,
} from "../dist/index.js";
import {
  expectsStructuredResponse,
  isOk,
  softErrorReason,
  withNotes,
} from "../dist/runtime/outcome.js";
import { finishRead, SoftError } from "../dist/runtime/errors.js";
import { startFixtureSite } from "./fixture-site.mjs";
import { browseShop, NodeRecorder, tempHome } from "./helpers.mjs";
import { FakeBrowser } from "./fake-browser.mjs";
import { exchange } from "./shape-exchanges.mjs";

async function shop(t, extra) {
  const site = await startFixtureSite();
  t.after(() => site.close());
  const recorder = await browseShop(site.origin);
  if (extra) await extra(recorder);
  const { model } = await buildSiteModel(parseCapture(JSON.stringify(recorder.har()), "flow"), {
    site: new URL(site.origin).host,
  });
  return { site, model };
}

test("direct calls: typed operations, query and path parameters", async (t) => {
  const { model } = await shop(t);
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const page = await api.listProducts({ limit: 2 });
  assert.equal(page.items.length, 2);
  const product = await api.getProduct({ productId: 1005 });
  assert.equal(product.product.id, 1005);
  assert.equal((await api.getFeedNews()).headline, "Sale");
  assert.ok((await api.getFeedDeals()).deals);
});

test("missing inputs are resolved from the operations that produce them", async (t) => {
  const { model } = await shop(t);
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const product = await api.getProduct();
  assert.equal(product.product.id, 1000, "the first id from listProducts");
  const reviews = await api.listProductsReviews();
  assert.equal(reviews.reviews.length, 3, "chained: listProducts → getProduct → reviews");
  const bare = structuredClone(model);
  bare.operations.find((o) => o.id === "getProduct").dependencies = [];
  const unresolved = await siteMapper(model.site, {
    model: bare,
    transport: "direct",
    session: false,
  });
  await assert.rejects(
    () => unresolved.getProduct(),
    (error) => error instanceof MissingParams && /path:productId/.test(error.message),
  );
});

test("async iterators walk cursor and page-number pagination", async (t) => {
  const { model, site } = await shop(t);
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const all = [];
  for await (const item of api.paginate.listProducts({ limit: 5 })) all.push(item.id);
  assert.equal(all.length, site.products.length);
  assert.equal(new Set(all).size, all.length);
  const reviews = [];
  for await (const review of api.paginate("listProductsReviews", { productId: 1000 }))
    reviews.push(review.id);
  assert.equal(reviews.length, 7);
  const capped = [];
  for await (const item of api.paginate.listProducts({ limit: 5 }, { maxItems: 7 }))
    capped.push(item);
  assert.equal(capped.length, 7);
});

test("GraphQL and JSON-RPC calls take variables and params", async (t) => {
  const { model } = await shop(t);
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const search = await api.searchProducts({ variables: { term: "Product 2" } });
  assert.ok(search.data.search.edges.every((edge) => edge.node.name.includes("Product 2")));
  const category = await api.graphqlabc123de({ variables: { slug: "bags" } });
  assert.equal(category.data.category.name, "Category bags");
  const stock = await api.inventoryCheck({ params: { sku: "zz" } });
  assert.equal(stock.result.sku, "zz");
});

test("429s are retried with back-off", async (t) => {
  const { model } = await shop(t, async (r) => {
    await r.request("GET", "/api/flaky");
    await r.request("GET", "/api/flaky");
  });
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const id = model.operations.find((o) => o.path === "/api/flaky").id;
  assert.deepEqual(await api.call(id), { ok: true });
});

test("in-page calls: the site's cookies apply, and its own fetch signs requests", async (t) => {
  const { model } = await shop(t);
  const browser = new FakeBrowser();
  const api = await siteMapper(model.site, {
    model,
    transport: "page",
    bridge: async () => browser,
    session: false,
  });
  await assert.rejects(
    () => api.createCart({ productId: 1004, quantity: 3 }),
    /changes state; writes go through the site's page UI/,
  );
  const product = await api.getProduct({ productId: 1005 });
  assert.equal(product.product.id, 1005);
  const signed = await api.getSigned({ q: "hello" });
  assert.deepEqual(signed, { secret: "signed-ok", q: "hello" });
  const call = browser.calls.find((c) => c.url.includes("/api/signed"));
  assert.ok(call.headers["x-signature"], "signed by the page's wrapper, not by site-to-api");
});

test("auto transport: public calls go direct, signed calls go through the page", async (t) => {
  const { model } = await shop(t);
  const browser = new FakeBrowser();
  const api = await siteMapper(model.site, { model, bridge: async () => browser, session: false });
  assert.equal((await api.getSigned({ q: "x" })).secret, "signed-ok");
  assert.ok(browser.calls.some((c) => c.url.includes("/api/signed")));
});

test("JSON sent with a form label is replayed as the same JSON, under the same label", async (t) => {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({ type: request.headers["content-type"], body });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ hits: [{ title: JSON.parse(body).query }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/1/indexes/items/query?key=abc`;
  const entry = (query) => ({
    startedDateTime: new Date().toISOString(),
    request: {
      method: "POST",
      url,
      headers: [{ name: "content-type", value: "application/x-www-form-urlencoded" }],
      queryString: [{ name: "key", value: "abc" }],
      postData: {
        mimeType: "application/x-www-form-urlencoded",
        text: JSON.stringify({ query, page: 0 }),
      },
    },
    response: {
      status: 200,
      headers: [{ name: "content-type", value: "application/json" }],
      content: { mimeType: "application/json", text: JSON.stringify({ hits: [{ title: query }] }) },
    },
    _resourceType: "fetch",
  });
  const har = { log: { version: "1.2", entries: [entry("rust"), entry("go")] } };
  const { model } = await buildSiteModel(parseCapture(JSON.stringify(har), "search"), {
    site: "127.0.0.1",
  });
  const operation = model.operations.find((o) => o.path === "/1/indexes/items/query");
  assert.ok(operation, model.operations.map((o) => o.path).join(", "));
  const api = await siteMapper(model.site, { model, transport: "direct", session: false });
  const result = await api.call(operation.id, { query: "python", page: 0 });
  assert.equal(result.hits[0].title, "python");
  assert.match(received.at(-1).type, /x-www-form-urlencoded/);
  assert.deepEqual(JSON.parse(received.at(-1).body), { query: "python", page: 0 });
});

test("useBrowser routes every browser call through another app's connection", async (t) => {
  const { model } = await shop(t);
  const browser = new FakeBrowser();
  useBrowser(browser);
  t.after(() => useBrowser(undefined));
  const api = await siteMapper(model.site, { model, session: false });
  assert.equal((await api.getSigned({ q: "y" })).secret, "signed-ok");
  assert.ok(browser.calls.some((c) => c.url.includes("/api/signed")));
});

test("direct calls with an exported session send its cookies", async (t) => {
  const { model, site } = await shop(t);
  const recorder = new NodeRecorder(site.origin);
  await recorder.request("GET", "/", { type: "document" });
  const session = {
    site: model.site,
    savedAt: new Date().toISOString(),
    cookies: [...recorder.cookies].map(([name, value]) => ({
      name,
      value,
      domain: "127.0.0.1",
      path: "/",
    })),
  };
  const transport = new DirectTransport(session);
  const response = await transport.send(
    { operationId: "x", origin: site.origin, method: "GET", url: site.origin + "/", headers: {} },
    { auth: [], home: site.origin + "/" },
  );
  assert.equal(response.status, 200);
  assert.match(
    response.text,
    /csrf-[0-9a-f]{8}/,
    "the same session, so the page shows its CSRF token",
  );
});

test("the page transport reuses PageTransport's tab code", () => {
  assert.equal(typeof new PageTransport(async () => ({})).inPage, "function");
});

test("page calls carry the sign-in header the site's own code sent, when none is recorded", async (t) => {
  const site = await startFixtureSite();
  t.after(() => site.close());
  const request = (headers) => ({
    operationId: "listProducts",
    origin: site.origin,
    method: "GET",
    url: `${site.origin}/api/products`,
    headers,
  });
  const context = { auth: [], home: `${site.origin}/` };

  const browser = new FakeBrowser();
  browser.sessionHeaders = { authorization: "Bearer live-token" };
  await new PageTransport(async () => browser).send(request({}), context);
  const sent = browser.calls.find((call) => call.url.endsWith("/api/products"));
  assert.equal(sent.headers.authorization, "Bearer live-token");

  // A header the request already has wins, and engines without the headers send none.
  const plain = new FakeBrowser();
  await new PageTransport(async () => plain).send(
    request({ authorization: "Bearer given" }),
    context,
  );
  assert.equal(
    plain.calls.find((call) => call.url.endsWith("/api/products")).headers.authorization,
    "Bearer given",
  );
  const none = new FakeBrowser();
  await new PageTransport(async () => none).send(request({}), context);
  assert.equal(
    none.calls.find((call) => call.url.endsWith("/api/products")).headers.authorization,
    undefined,
  );
});

test("a mapped X GraphQL page call carries the live bearer, CSRF and client headers", async (t) => {
  const site = await startFixtureSite();
  t.after(() => site.close());
  const endpoint = `${site.origin}/i/api/graphql/DrWS8jRKzpxEpoUlbfPw/UserOriginalsTimeline`;
  const call = (userId) => ({
    ...exchange(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer <redacted>",
        "x-csrf-token": "<redacted>",
        "x-client-transaction-id": "<redacted>",
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
        "x-twitter-client-language": "en",
      },
      requestBody: JSON.stringify({
        operationName: "UserOriginalsTimeline",
        query: "query UserOriginalsTimeline($userId: String!) { user(id: $userId) { id } }",
        variables: { userId },
      }),
      json: { data: { user: { id: userId } } },
    }),
    requestCookies: ["auth_token", "ct0"],
  });
  const { model } = await buildSiteModel([call("1"), call("2")], {
    site: new URL(site.origin).host,
  });
  const operation = model.operations.find((item) =>
    item.id.toLowerCase().includes("useroriginalstimeline"),
  );
  assert.ok(operation, model.operations.map((item) => item.id).join(", "));
  const browser = new FakeBrowser();
  browser.cookies.set("ct0", "csrf-from-cookie");
  browser.cookies.set("auth_token", "cookie-auth");
  browser.httpOnly.add("auth_token");
  browser.sessionHeaders = {
    authorization: "Bearer live-x-bearer",
    "x-csrf-token": "csrf-from-header",
    "x-client-transaction-id": "tx-live",
  };
  const api = await siteMapper(model.site, {
    model,
    transport: "page",
    bridge: async () => browser,
    session: false,
  });
  await api.call(operation.id, { userId: "3" }).catch(() => undefined);
  const sent = browser.calls.find((item) => item.url.includes("UserOriginalsTimeline"));
  assert.ok(sent, JSON.stringify(browser.calls.map((item) => item.url)));
  assert.equal(sent.headers.authorization, "Bearer live-x-bearer");
  assert.equal(sent.headers["x-csrf-token"], "csrf-from-cookie");
  assert.equal(sent.headers["x-client-transaction-id"], "tx-live");
  assert.equal(sent.headers["x-twitter-active-user"], "yes");
  assert.equal(sent.headers["x-twitter-auth-type"], "OAuth2Session");
  assert.equal(sent.headers["x-twitter-client-language"], "en");
  assert.doesNotMatch(JSON.stringify(sent.headers), /<redacted>/);
});

test("watch reports only items that are new, changed or gone since the last check", async (t) => {
  await tempHome(t);
  const { model } = await shop(t);
  const options = { model, transport: "direct", session: false, name: "products" };
  const first = await watch(model.site, "listProducts", { limit: 2 }, options);
  assert.equal(first.first, true);
  assert.equal(first.total, 2);
  assert.deepEqual(first.new, []);
  const same = await watch(model.site, "listProducts", { limit: 2 }, options);
  assert.equal(same.first, false);
  assert.deepEqual([same.new.length, same.changed.length, same.removed.length], [0, 0, 0]);
  const more = await watch(model.site, "listProducts", { limit: 3 }, options);
  assert.equal(more.new.length, 1);
  assert.equal(more.new[0].id, 1002);
  const fewer = await watch(model.site, "listProducts", { limit: 2 }, options);
  assert.deepEqual(fewer.removed, ["1002"]);
  assert.equal(fewer.new.length, 0, "an item seen before is not new again");
});

test("a direct call refused below HTTP retries through the page", async (t) => {
  const { model } = await shop(t);
  const publicModel = structuredClone(model);
  for (const operation of publicModel.operations) operation.security = [];
  let page = 0;
  const refused = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
  const api = await siteMapper(model.site, {
    model: publicModel,
    transport: "auto",
    session: false,
    retries: 0,
    transports: {
      direct: {
        name: "direct",
        async send() {
          throw refused;
        },
      },
      page: {
        name: "page",
        async send() {
          page += 1;
          return { status: 200, headers: {}, json: { items: [{ id: 7 }] } };
        },
      },
    },
  });
  const response = await api.request("listProducts", { limit: 1 });
  assert.equal(response.status, 200);
  assert.equal(page, 1, "the browser got the call");
  assert.match(response.notes?.[0] ?? "", /went through the browser/);
});

test("a direct DNS failure is not retried through the page", async (t) => {
  const { model } = await shop(t);
  const publicModel = structuredClone(model);
  for (const operation of publicModel.operations) operation.security = [];
  let page = 0;
  const api = await siteMapper(model.site, {
    model: publicModel,
    transport: "auto",
    session: false,
    retries: 0,
    transports: {
      direct: {
        name: "direct",
        async send() {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND nope.example"), {
            cause: { code: "ENOTFOUND" },
          });
        },
      },
      page: {
        name: "page",
        async send() {
          page += 1;
          return { status: 200, headers: {}, json: {} };
        },
      },
    },
  });
  await assert.rejects(
    () => api.request("listProducts", { limit: 1 }),
    (error) => error.cause?.code === "ENOTFOUND",
  );
  assert.equal(page, 0, "no browser for a name that does not resolve");
});

test("a page fetch blocked by an extension retries directly and says so", async (t) => {
  const { model } = await shop(t);
  let direct = 0;
  const api = await siteMapper(model.site, {
    model,
    transport: "page",
    session: false,
    transports: {
      page: {
        name: "page",
        async send() {
          throw new Error("OPERATION_FAILED: TypeError: Failed to fetch");
        },
      },
      direct: {
        name: "direct",
        async send() {
          direct += 1;
          return { status: 200, headers: {}, json: { items: [{ id: 1 }] } };
        },
      },
    },
  });
  const response = await api.request("listProducts", { limit: 2 });
  assert.equal(response.status, 200);
  assert.equal(direct, 1, "one retry, over the direct transport");
  assert.match(response.notes?.[0] ?? "", /ad blocker.*retried directly/);

  const value = await api.call("listProducts", { limit: 2 });
  assert.equal(value.items[0].id, 1);
  assert.match(value.notes[0], /retried directly/);
});

test("a search read does not fire a write just to fill a traced input", async () => {
  const seen = [];
  const param = (name, place, extra) => ({
    name,
    in: place,
    required: false,
    schema: { type: "string" },
    ...extra,
  });
  const model = {
    site: "amazon.in",
    pages: [],
    security: [],
    origins: ["https://www.amazon.in"],
    operations: [
      {
        id: "createMpVerify",
        method: "POST",
        origin: "https://www.amazon.in",
        path: "/mp_verify",
        kind: "rest",
        params: [],
        responses: {},
        role: "action",
        security: [],
        dependencies: [],
        confidence: 1,
        bucket: "high",
        flags: [],
        sampleCount: 1,
        sources: [],
        pageUrls: [],
        samples: [],
      },
      {
        id: "sQuery",
        method: "GET",
        origin: "https://www.amazon.in",
        path: "/s/query",
        kind: "rest",
        params: [
          param("k", "query", { required: true }),
          param("qid", "query"),
          param("x-amzn-flow-closure-id", "header", { required: true, constant: "flow-1" }),
        ],
        responses: { 200: { mime: "application/json", schema: { type: "object" } } },
        role: "read",
        security: [],
        dependencies: [
          {
            target: "query:qid",
            source: { kind: "response", operationId: "createMpVerify", pointer: "/token" },
            confidence: 1,
          },
          {
            target: "header:x-amzn-flow-closure-id",
            source: { kind: "response", operationId: "createMpVerify", pointer: "/token" },
            confidence: 1,
          },
        ],
        confidence: 1,
        bucket: "high",
        flags: [],
        sampleCount: 1,
        sources: [],
        pageUrls: [],
        samples: [],
      },
    ],
  };
  const api = await siteMapper("amazon.in", {
    model,
    transport: "direct",
    session: false,
    transports: {
      direct: {
        name: "direct",
        async send(request) {
          seen.push(request);
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            json: { products: [{ title: "PS5", price: 44990, url: "/dp/B0XXX" }] },
          };
        },
      },
    },
  });
  const value = await api.call("sQuery", { k: "PlayStation 5" });
  assert.equal(value.products[0].price, 44990);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /[?&]k=PlayStation\+5|[?&]k=PlayStation%205/);
  assert.doesNotMatch(seen[0].url, /qid=/);
  assert.equal(seen[0].headers["x-amzn-flow-closure-id"], "flow-1");
  assert.doesNotMatch(seen[0].url, /mp_verify/);
});

test("an HTTP 200 carrying a JSON error is a soft error, never data", () => {
  const errored = { status: 200, headers: {}, json: { error: "session expired" } };
  assert.match(softErrorReason(errored), /session expired/);
  assert.equal(isOk(errored), false);
  assert.throws(
    () => finishRead("getMe", errored),
    (error) => error instanceof SoftError && /error inside it/.test(error.message),
  );
  assert.match(
    softErrorReason({ status: 200, headers: {}, json: { ok: false, message: "nope" } }),
    /ok: false/,
  );
  assert.match(
    softErrorReason({ status: 201, headers: {}, json: { errors: [{ message: "bad field" }] } }),
    /bad field/,
  );
  assert.match(
    softErrorReason({
      status: 200,
      headers: {},
      json: { errors: [{ message: "denied" }], data: null },
    }),
    /denied/,
  );
});

test("error markers beside real data, or empty, are not soft errors", () => {
  for (const json of [
    { items: [{ id: 1 }], error: null },
    { data: { user: { id: 7 } }, errors: [{ message: "one field lagged" }] },
    { results: [], errors: [] },
    { ok: true, total: 3 },
    { status: "errorCount", values: [1, 2] },
  ]) {
    const response = { status: 200, headers: {}, json };
    assert.equal(softErrorReason(response), undefined, JSON.stringify(json));
    assert.equal(isOk(response), true, JSON.stringify(json));
  }
});

test("F5/J11: expectsStructured rejects unexpected HTML login pages (OTP, passwordless) but keeps HTML operations", () => {
  const url = "https://shop.example/data";
  const html = (text) => ({
    status: 200,
    headers: { "content-type": "text/html" },
    url,
    text,
    expectsStructured: true,
  });
  const otp = html(
    "<!doctype html><html><body><form><input name='email'><input autocomplete='one-time-code'></form><p>We sent a code. Enter it to continue.</p></body></html>",
  );
  assert.match(softErrorReason(otp), /HTML sign-in form instead of structured data/);
  assert.equal(isOk(otp), false);
  assert.throws(
    () => finishRead("items", otp),
    (error) => error instanceof SoftError && /HTML sign-in form/.test(error.reason),
  );
  const passwordless = html(
    "<!doctype html><html><body><h1>Sign in to continue</h1><p>Use your email link.</p></body></html>",
  );
  assert.match(softErrorReason(passwordless), /HTML sign-in form instead of structured data/);
  assert.equal(isOk(passwordless), false);
  const loginWallNoPassword = html(
    "<form><input name='email'><button>Continue</button></form><p>Please log in to see orders.</p>",
  );
  assert.equal(isOk(loginWallNoPassword), false);
  const genericHtml = html("<!doctype html><html><body><main>Maintenance</main></body></html>");
  assert.match(
    softErrorReason(genericHtml),
    /unexpected HTML page instead of the recorded structured/,
  );
  assert.equal(isOk(genericHtml), false);
  // An intentionally HTML operation (recorded text/html) keeps working.
  const intentional = {
    ...html("<!doctype html><html><body><h1>Sign in to continue</h1></body></html>"),
    expectsStructured: false,
  };
  assert.equal(softErrorReason(intentional), undefined);
  assert.equal(isOk(intentional), true);
  assert.equal(
    finishRead("htmlPage", intentional),
    "<!doctype html><html><body><h1>Sign in to continue</h1></body></html>",
  );
  // A real JSON answer for a structured operation is never touched.
  assert.equal(
    softErrorReason({
      status: 200,
      headers: {},
      url,
      json: { items: [] },
      expectsStructured: true,
    }),
    undefined,
  );
});

test("F6/J12: an explicit null on a required input is a missing-required-field error, distinct from optional nulls", async (t) => {
  const { model } = await shop(t);
  const recorded = structuredClone(model);
  const op = recorded.operations.find((item) => item.id === "listProducts");
  op.params = [
    ...op.params.map((param) => (param.name === "limit" ? { ...param, required: true } : param)),
    { name: "note", in: "query", required: false, schema: { type: "string" }, examples: ["keep"] },
  ];
  const seen = [];
  const api = await siteMapper(recorded.site, {
    model: recorded,
    transport: "direct",
    session: false,
    transports: {
      direct: {
        name: "direct",
        send: async (request) => {
          seen.push(request.url);
          return { status: 200, headers: {}, json: { items: [] } };
        },
      },
    },
  });
  await assert.rejects(
    () => api.call("listProducts", { limit: null }),
    (error) => error instanceof MissingParams && /query:limit/.test(error.message),
  );
  assert.equal(seen.length, 0, "no request is sent for a null required field");
  await api.call("listProducts", { limit: 2, note: null });
  assert.equal(seen.length, 1);
  const sent = new URL(seen[0]);
  assert.equal(sent.searchParams.get("limit"), "2");
  assert.equal(
    sent.searchParams.has("note"),
    false,
    "a null optional field is omitted, never replayed",
  );
});

test("a login wall served with 200 is a soft error; a real failure status is not", () => {
  const wall = {
    status: 200,
    headers: {},
    url: "https://shop.example/login?next=/orders",
    text: '<form><input name="email"><input type="password"></form> Sign in to continue',
  };
  assert.match(softErrorReason(wall), /sign-in page/);
  assert.equal(isOk(wall), false);
  const content = {
    status: 200,
    headers: {},
    url: "https://shop.example/orders",
    text: "Your orders. Sign in to see offers.",
  };
  assert.equal(softErrorReason(content), undefined);
  const failed = { status: 500, headers: {}, json: { error: "boom" } };
  assert.equal(softErrorReason(failed), undefined, "non-2xx keeps its own HTTP error path");
});

test("a 200 inline password form is a wall, not a mapped API result", () => {
  const url = "https://shop.example/api/items";
  const text = "<!doctype html><form><input name='login'><input TYPE = password></form>";
  const response = { status: 200, headers: { "content-type": "text/html" }, url, text };
  assert.equal(isOk(response), false);
  assert.throws(
    () => finishRead("items", response),
    (error) =>
      error instanceof SoftError &&
      /HTML sign-in form instead of structured data/.test(error.reason),
  );
  assert.equal(finishRead("html", { ...response, expectsStructured: false }), text);
  assert.equal(isOk({ ...response, text: "<main>Here are the items</main>" }), true);
  assert.equal(isOk({ ...response, text: "<!-- " + text + " -->" }), true);
  assert.equal(isOk({ ...response, text: "<script>" + JSON.stringify(text) + "</script>" }), true);
  assert.equal(isOk({ ...response, text: '<form><input title="type=password"></form>' }), true);
  const expectsStructured = expectsStructuredResponse({
    200: { mime: "application/problem+json" },
  });
  assert.equal(isOk({ ...response, url: "https://shop.example/data", expectsStructured }), false);
  assert.equal(expectsStructuredResponse({ 200: { mime: "text/html" } }), false);
  assert.equal(expectsStructuredResponse({ 401: { mime: "application/json" } }), undefined);
});

test("mapped transports honor the recorded body type even outside /api", async (t) => {
  const { model } = await shop(t);
  const html = "<form><input type=password></form>";
  const url = "https://shop.example/items";
  for (const transport of ["direct", "page"]) {
    const recorded = structuredClone(model);
    const op = recorded.operations.find(({ id }) => id === "listProducts");
    const create = () =>
      siteMapper(recorded.site, {
        model: recorded,
        transport,
        session: false,
        transports: {
          [transport]: {
            name: transport,
            async send() {
              return { status: 200, headers: { "content-type": "text/html" }, text: html, url };
            },
          },
        },
      });
    const api = await create();
    await assert.rejects(() => api.call(op.id, { limit: 1 }), SoftError);
    op.responses = { 200: { mime: "text/html" } };
    assert.equal(await (await create()).call(op.id, { limit: 1 }), html);
  }
});

test("fallback notes are kept transparently for list and plain answers", () => {
  const list = { json: [{ id: 1 }], notes: ["retried in the browser"] };
  assert.deepEqual(withNotes(list), {
    data: [{ id: 1 }],
    notes: ["retried in the browser"],
  });
  const text = { text: "plain", notes: ["went through the page"] };
  assert.deepEqual(withNotes(text), {
    data: "plain",
    notes: ["went through the page"],
  });
  assert.deepEqual(withNotes({ json: [{ id: 1 }] }), [{ id: 1 }]);
});
