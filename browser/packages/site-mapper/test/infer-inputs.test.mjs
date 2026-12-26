import assert from "node:assert/strict";
import test from "node:test";
import { buildSiteModel } from "../dist/index.js";
import { buildRequest } from "../dist/runtime/request.js";
import { exchange } from "./shape-exchanges.mjs";

const O = "https://wiki.example";
const op = (model, path) => model.operations.find((o) => o.path === path);

test("query plumbing is hidden; other constants are optional inputs with defaults", async () => {
  const exchanges = ["graph", "tree"].map((q) =>
    exchange(`${O}/w/api.php?action=query&format=json&formatversion=2&prop=info&srsearch=${q}`, {
      json: { query: { search: [{ title: q }] } },
    }),
  );
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const params = Object.fromEntries(op(model, "/w/api.php").params.map((p) => [p.name, p]));
  assert.equal(params.format.constant, "json");
  assert.equal(params.formatversion.constant, "2");
  assert.equal(params.prop.constant, undefined);
  assert.equal(params.prop.default, "info");
  assert.equal(params.prop.required, false);
  const { request } = buildRequest(op(model, "/w/api.php"), { srsearch: "x" });
  const url = new URL(request.url);
  assert.equal(url.searchParams.get("prop"), "info");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(
    buildRequest(op(model, "/w/api.php"), { srsearch: "x", prop: "links" }).request.url.includes(
      "prop=links",
    ),
    true,
  );
});

test("body constants: plumbing hidden, the rest defaults the caller may change", async () => {
  const exchanges = ["n1", "n2"].map((text) =>
    exchange(`${O}/notes`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      requestBody: new URLSearchParams({ _action: "create", text, _: "1" }).toString(),
      json: { created: text },
    }),
  );
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const notes = op(model, "/notes");
  assert.deepEqual(notes.requestBody.defaults, { _action: "create" });
  assert.deepEqual(notes.requestBody.constants, { _: 1 });
  const body = new URLSearchParams(buildRequest(notes, { text: "n3" }).request.body);
  assert.equal(body.get("_action"), "create");
  assert.equal(
    new URLSearchParams(buildRequest(notes, { text: "n3", _action: "delete" }).request.body).get(
      "_action",
    ),
    "delete",
  );
});

test("enums need 20 samples and at most 6 values, never for search words", async () => {
  const sorts = ["new", "top", "hot"];
  const exchanges = Array.from({ length: 24 }, (_, i) =>
    exchange(`${O}/api/items?q=${["lamp", "desk"][i % 2]}&sort=${sorts[i % 3]}&n=${i}`, {
      json: { items: [{ id: i }] },
    }),
  );
  const few = exchanges.slice(0, 6);
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const params = Object.fromEntries(op(model, "/api/items").params.map((p) => [p.name, p]));
  assert.deepEqual(params.sort.schema.enum, ["hot", "new", "top"]);
  assert.equal(params.q.schema.enum, undefined);
  assert.deepEqual(params.q.examples, ["lamp", "desk"]);
  const small = (await buildSiteModel(few, { site: "wiki.example" })).model;
  const sort = op(small, "/api/items").params.find((p) => p.name === "sort");
  assert.equal(sort.schema.enum, undefined);
});

test("multipart bodies give text fields and binary file fields", async () => {
  const boundary = "----b1";
  const exchanges = ["one.txt", "two.txt"].map((name) =>
    exchange(`${O}/upload`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      requestBody:
        `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${name}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\nhi\r\n--${boundary}--\r\n`,
      json: { ok: true, bytes: 10 },
    }),
  );
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const props = op(model, "/upload").requestBody.schema.properties;
  assert.equal(props.title.type, "string");
  assert.deepEqual(props.file, { type: "string", format: "binary" });
});

test("NDJSON answers are arrays; GraphQL variables are always an object", async () => {
  const hash = "a".repeat(64);
  const exchanges = [
    exchange(`${O}/api/stream?q=a`, { body: '{"i":0}\n{"i":1}\n', mime: "application/x-ndjson" }),
    exchange(`${O}/api/stream?q=b`, { body: '{"i":0}\n', mime: "application/x-ndjson" }),
    ...["paris", "rome"].map((t) =>
      exchange(
        `${O}/gql/Suggest/${hash}?operationName=Suggest&variables=${encodeURIComponent(JSON.stringify({ query: t }))}&extensions=${encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }))}`,
        { json: { data: { s: [{ name: t }] } } },
      ),
    ),
  ];
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const stream = op(model, "/api/stream");
  assert.equal(stream.responses["200"].schema.type, "array");
  const gql = model.operations.find((o) => o.kind === "graphql");
  const variables = gql.params.find((p) => p.name === "variables");
  assert.equal(variables.schema.type, "object");
  assert.ok(variables.schema.properties.query);
});

test("auth provenance tags become scheme sources; no value is stored", async () => {
  const exchanges = [
    exchange(`${O}/api/token`, { json: { token: "tok-live-1" } }),
    exchange(`${O}/api/me`, {
      headers: { authorization: "Bearer tok-live-1", "x-csrf-token": "C456" },
      json: { user: "alice" },
      provenance: { authorization: `response:${O}/api/token#/token`, "x-csrf-token": "meta:csrf" },
    }),
  ];
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const bearer = model.security.find((s) => s.type === "bearer");
  assert.deepEqual(bearer.source, { kind: "response", operationId: "token", pointer: "/token" });
  const csrf = model.security.find((s) => s.type === "csrf");
  assert.deepEqual(csrf.source, { kind: "meta", name: "csrf" });
});

test("a mapped X GraphQL operation keeps auth headers as session-derived page headers, never from placeholders", async () => {
  const X = "https://x.com";
  const query =
    "query UserOriginalsTimeline($userId: String!, $count: Int!) { user(id: $userId) { timeline(count: $count) { id } } }";
  const call = (userId) => ({
    ...exchange(`${X}/i/api/graphql/DrWS8jRKzpxEpoUlbfPw/UserOriginalsTimeline`, {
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
        query,
        operationName: "UserOriginalsTimeline",
        variables: { userId, count: 20 },
      }),
      json: { data: { user: { timeline: [] } } },
    }),
    requestCookies: ["auth_token", "ct0"],
  });
  const { model } = await buildSiteModel([call("1"), call("2")], { site: "x.com" });
  const saved = JSON.stringify(model);
  assert.doesNotMatch(saved, /<redacted>/);
  assert.doesNotMatch(saved, /Bearer /);
  const gql = model.operations.find((operation) =>
    operation.id.toLowerCase().includes("useroriginalstimeline"),
  );
  assert.ok(gql, model.operations.map((operation) => operation.id).join(", "));
  for (const name of ["authorization", "x-csrf-token", "x-client-transaction-id"]) {
    const param = gql.params.find((item) => item.name === name);
    assert.equal(param?.derived, "session", `${name} is session-derived`);
    assert.equal(param?.constant, undefined, `${name} value is not stored`);
    assert.equal(param?.examples, undefined, `${name} example is not stored`);
  }
  const csrf = model.security.find((scheme) => scheme.type === "csrf");
  assert.deepEqual(csrf.source, { kind: "cookie", name: "ct0" });
  const { request } = buildRequest(gql, { variables: { userId: "3", count: 5 } });
  assert.equal(request.headers["x-twitter-active-user"], "yes");
  assert.equal(request.headers["x-twitter-auth-type"], "OAuth2Session");
  assert.equal(request.headers["x-twitter-client-language"], "en");
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers["x-csrf-token"], undefined);
  assert.equal(request.headers["x-client-transaction-id"], undefined);
  for (const name of ["authorization", "x-csrf-token", "x-client-transaction-id"]) {
    assert.ok(request.pageHeaders?.includes(name), `page transport fills ${name}`);
  }
});

test("one captured read sample keeps its required query values for rung-0 replay", async () => {
  const single = exchange(
    `${O}/w/api.php?action=cirrus-config-dump&format=json&formatversion=2&prop=usertesting`,
    { json: { CirrusSearchActiveUserTest: "" } },
  );
  const { model } = await buildSiteModel([single], { site: "wiki.example" });
  const config = op(model, "/w/api.php");
  const params = Object.fromEntries(config.params.map((p) => [p.name, p]));
  assert.equal(params.format.constant, "json");
  assert.equal(params.formatversion.constant, "2");
  assert.equal(params.prop.default, "usertesting");
  assert.equal(params.prop.required, false);
  const { request } = buildRequest(config, {});
  const url = new URL(request.url);
  assert.equal(url.searchParams.get("prop"), "usertesting");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(
    buildRequest(config, { prop: "usertestingonly" }).request.url.includes("prop=usertestingonly"),
    true,
  );
});

test("a read's varying search word is replayable, a write keeps its required input", async () => {
  const reads = ["dune", "apollo"].map((q) =>
    exchange(`${O}/w/rest.php/v1/search/title?q=${q}&limit=10`, {
      json: { pages: [{ title: q }] },
    }),
  );
  const { model } = await buildSiteModel(reads, { site: "wiki.example" });
  const search = op(model, "/w/rest.php/v1/search/title");
  const q = search.params.find((p) => p.name === "q");
  assert.equal(q.required, false);
  assert.equal(q.default, "dune");
  assert.equal(new URL(buildRequest(search, {}).request.url).searchParams.get("q"), "dune");
  assert.equal(
    new URL(buildRequest(search, { q: "mars" }).request.url).searchParams.get("q"),
    "mars",
  );

  const write = exchange(`${O}/api/delete?item=7`, { method: "POST", json: { ok: true } });
  const written = (await buildSiteModel([write], { site: "wiki.example" })).model;
  const remove = written.operations[0];
  assert.equal(remove.role, "action");
  assert.equal(remove.params.find((p) => p.name === "item")?.default, undefined);
});

test("a secret query parameter is never stored as a constant, default or example", async () => {
  const exchanges = ["lamp", "desk"].map((q) =>
    exchange(`${O}/api/search?q=${q}&api_key=live-secret-123`, {
      json: { items: [{ title: q }] },
    }),
  );
  const { model } = await buildSiteModel(exchanges, { site: "wiki.example" });
  const search = op(model, "/api/search");
  const key = search.params.find((param) => param.name === "api_key");
  assert.equal(key.constant, undefined);
  assert.equal(key.default, undefined);
  assert.equal(key.examples, undefined);
  assert.equal(
    JSON.stringify(model).includes("live-secret-123"),
    false,
    "the value is never stored anywhere in the model",
  );
  const scheme = model.security.find((item) => item.key === "api_key");
  assert.equal(scheme?.source, undefined, "no credential value is stored with the scheme");
  const sampleUrl = decodeURIComponent(search.samples[0].url);
  assert.equal(sampleUrl.includes("live-secret-123"), false);
  assert.equal(sampleUrl.includes("<redacted>"), true);
  const { missing } = buildRequest(search, { q: "chair" });
  assert.deepEqual(missing, ["query:api_key"]);

  const legacy = {
    ...search,
    params: search.params.map((param) =>
      param.name === "api_key"
        ? { ...param, required: false, default: "stale-secret", examples: ["old-secret"] }
        : param,
    ),
  };
  const { request } = buildRequest(legacy, { q: "chair" });
  assert.equal(new URL(request.url).searchParams.get("api_key"), null);
});

test("a redacted placeholder never becomes an input example", async () => {
  const single = exchange(`${O}/api/items?filter=<redacted>`, {
    json: { items: [{ id: 1 }] },
  });
  const { model } = await buildSiteModel([single], { site: "wiki.example" });
  const filter = op(model, "/api/items").params.find((param) => param.name === "filter");
  assert.deepEqual(filter.examples, []);
});
