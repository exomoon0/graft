import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import * as http2 from "node:http2";
import {
  FastPoller,
  Http2Transport,
  clampInterval,
  diffSnapshots,
  parseRetryAfter,
  snapshotFromResponse,
} from "../dist/index.js";
function response(body, contentType) {
  return {
    url: "http://127.0.0.1/items",
    status: 200,
    headers: { "content-type": contentType },
    contentType,
    body,
  };
}
function listenHttp2(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
function listenHttp(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
function snapshot(rows) {
  return {
    url: "http://127.0.0.1/items",
    kind: "json",
    fetchedAt: /* @__PURE__ */ new Date().toISOString(),
    hash: "x",
    rows,
  };
}
function row(key, value) {
  return { key, value, fields: { name: value } };
}
test("poll interval stays inside the 500ms to 5s safety band", () => {
  assert.equal(clampInterval(void 0), 1e3);
  assert.equal(clampInterval(500), 500);
  assert.equal(clampInterval(5e3), 5e3);
  assert.throws(() => clampInterval(499), /between 500ms and 5000ms/);
  assert.throws(() => clampInterval(5001), /between 500ms and 5000ms/);
  assert.throws(() => clampInterval(Number.NaN), /finite/);
});
test("Retry-After parsing accepts seconds and HTTP dates", () => {
  const now = Date.parse("2026-12-07T05:00:00.000Z");
  assert.equal(parseRetryAfter("2", now), 2e3);
  assert.equal(parseRetryAfter("0", now), 0);
  assert.equal(parseRetryAfter("Mon, 07 Dec 2026 05:00:03 GMT", now), 3e3);
  assert.equal(parseRetryAfter("nonsense", now), null);
  assert.equal(parseRetryAfter(void 0, now), null);
});
test("snapshots normalise JSON rows, HTML tables, and plain text", () => {
  const json = snapshotFromResponse(
    response(
      JSON.stringify({
        items: [
          { id: 1, name: "Alpha" },
          { id: 2, name: "Beta" },
        ],
      }),
      "application/json",
    ),
  );
  assert.equal(json.kind, "json");
  assert.deepEqual(
    json.rows.map((item) => item.key),
    ["id:1", "id:2"],
  );
  assert.equal(json.rows[0]?.fields.name, "Alpha");
  const html = snapshotFromResponse(
    response(
      '<table><tr><th>ID</th><th>Name</th></tr><tr data-id="7"><td>7</td><td>Alpha</td></tr></table>',
      "text/html",
    ),
  );
  assert.equal(html.kind, "html");
  assert.equal(html.rows.length, 1);
  assert.equal(html.rows[0]?.key, "data-id:7");
  assert.equal(html.rows[0]?.fields.ID, "7");
  assert.equal(html.rows[0]?.fields.Name, "Alpha");
  const text = snapshotFromResponse(response("one\ntwo\n", "text/plain"));
  assert.equal(text.kind, "text");
  assert.equal(text.rows.length, 2);
});
test("row diffs report additions, removals, changes, and order changes", () => {
  const before = snapshot([row("id:1", "Alpha"), row("id:2", "Beta")]);
  const after = snapshot([row("id:1", "Alpha"), row("id:2", "Beta 2"), row("id:3", "Gamma")]);
  const diff = diffSnapshots(before, after);
  assert.deepEqual(
    diff.added.map((item) => item.key),
    ["id:3"],
  );
  assert.deepEqual(
    diff.removed.map((item) => item.key),
    [],
  );
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0]?.key, "id:2");
  assert.deepEqual(diff.changed[0]?.changedFields, ["name"]);
  assert.equal(diff.orderChanged, true);
  assert.deepEqual(diff.rowCount, { before: 2, after: 3 });
  const reversed = diffSnapshots(after, snapshot([row("id:3", "Gamma"), row("id:1", "Alpha")]));
  assert.deepEqual(
    reversed.removed.map((item) => item.key),
    ["id:2"],
  );
  assert.deepEqual(reversed.added, []);
});
test("HTTP/2 transport reuses one persistent session across requests", async () => {
  let connections = 0;
  let requests = 0;
  const server = http2.createServer((request, responseStream) => {
    requests += 1;
    responseStream.writeHead(200, { "content-type": "application/json" });
    responseStream.end(JSON.stringify({ path: request.url, requests }));
  });
  server.on("connection", () => {
    connections += 1;
  });
  const port = await listenHttp2(server);
  const transport = new Http2Transport();
  try {
    const first = await transport.request(`http://127.0.0.1:${port}/one`, {
      headers: { accept: "application/json" },
    });
    const second = await transport.request(`http://127.0.0.1:${port}/two`, {
      headers: { accept: "application/json" },
    });
    assert.equal(first.status, 200);
    assert.equal(JSON.parse(first.body).path, "/one");
    assert.equal(JSON.parse(second.body).path, "/two");
    assert.equal(requests, 2);
    assert.equal(connections, 1);
  } finally {
    await transport.close();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
});
test("fast poller emits new rows, sends cookies, and posts to a loopback webhook", async () => {
  let clock = 18e11;
  let calls = 0;
  const cookiesSeen = [];
  const server = http2.createServer((request, responseStream) => {
    calls += 1;
    cookiesSeen.push(request.headers.cookie ?? "");
    responseStream.writeHead(200, { "content-type": "application/json" });
    const items =
      calls === 1
        ? [{ id: 1, name: "Alpha" }]
        : [
            { id: 1, name: "Alpha" },
            { id: 2, name: "Beta" },
          ];
    responseStream.end(JSON.stringify({ items }));
  });
  const port = await listenHttp2(server);
  const webhookBodies = [];
  const webhook = createHttpServer((request, response2) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      webhookBodies.push(Buffer.concat(chunks).toString("utf8"));
      response2.writeHead(204);
      response2.end();
    });
  });
  const webhookPort = await listenHttp(webhook);
  const events = [];
  const poller = new FastPoller({
    url: `http://127.0.0.1:${port}/items`,
    intervalMs: 500,
    cookies: [{ name: "sid", value: "abc" }],
    now: () => clock,
    onNewItems: (event) => {
      events.push(event.added.length);
    },
    webhook: { url: `http://127.0.0.1:${webhookPort}/hooks/new` },
  });
  try {
    const baseline = await poller.pollOnce();
    assert.equal(baseline.error, null);
    assert.equal(baseline.added, 0);
    assert.equal(cookiesSeen[0], "sid=abc");
    const early = await poller.pollOnce();
    assert.equal(early.skipped, "rate-limit");
    assert.equal(calls, 1);
    clock += 500;
    const second = await poller.pollOnce();
    assert.equal(second.added, 1);
    assert.equal(second.changed, 0);
    assert.equal(calls, 2);
    assert.deepEqual(events, [1]);
    assert.equal(webhookBodies.length, 1);
    const payload = JSON.parse(webhookBodies[0]);
    assert.equal(payload.added?.[0]?.key, "id:2");
  } finally {
    await poller.stop();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
    await new Promise((resolveClose) => webhook.close(() => resolveClose()));
  }
});
test("fast poller respects Retry-After before polling again", async () => {
  let clock = 19e11;
  let calls = 0;
  const server = http2.createServer((_request, responseStream) => {
    calls += 1;
    if (calls === 1) {
      responseStream.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "1",
      });
      responseStream.end(JSON.stringify({ error: "slow down" }));
      return;
    }
    responseStream.writeHead(200, { "content-type": "application/json" });
    responseStream.end(JSON.stringify({ items: [{ id: 1 }] }));
  });
  const port = await listenHttp2(server);
  const poller = new FastPoller({
    url: `http://127.0.0.1:${port}/items`,
    intervalMs: 500,
    now: () => clock,
  });
  try {
    const limited = await poller.pollOnce();
    assert.equal(limited.skipped, "rate-limit");
    assert.equal(limited.status, 429);
    assert.equal(calls, 1);
    clock += 999;
    const tooEarly = await poller.pollOnce();
    assert.equal(tooEarly.skipped, "rate-limit");
    assert.equal(calls, 1);
    clock += 1;
    const recovered = await poller.pollOnce();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.error, null);
    assert.equal(calls, 2);
  } finally {
    await poller.stop();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
});
test("non-loopback webhooks are rejected before any polling", () => {
  assert.throws(
    () =>
      new FastPoller({
        url: "http://127.0.0.1:9999/items",
        intervalMs: 500,
        webhook: { url: "https://example.com/hook" },
      }),
    /must stay on loopback/,
  );
});

test("conditional requests send If-None-Match and treat 304 as unchanged", async () => {
  let clock = 1_950_000_000_000;
  let calls = 0;
  const conditional = [];
  const server = http2.createServer((request, responseStream) => {
    calls += 1;
    conditional.push(request.headers["if-none-match"] ?? "");
    if (request.headers["if-none-match"] === '"v1"') {
      responseStream.writeHead(304, { etag: '"v1"' });
      responseStream.end();
      return;
    }
    responseStream.writeHead(200, { "content-type": "application/json", etag: '"v1"' });
    responseStream.end(JSON.stringify({ items: [{ id: 1, name: "Alpha" }] }));
  });
  const port = await listenHttp2(server);
  const poller = new FastPoller({
    url: `http://127.0.0.1:${port}/items`,
    intervalMs: 500,
    now: () => clock,
  });
  try {
    const first = await poller.pollOnce();
    assert.equal(first.status, 200);
    assert.equal(poller.getSnapshot()?.rows.length, 1);
    clock += 500;
    const second = await poller.pollOnce();
    assert.equal(second.status, 304);
    assert.equal(second.added, 0);
    assert.equal(second.error, null);
    assert.equal(poller.getSnapshot()?.rows.length, 1);
    assert.equal(calls, 2);
    assert.deepEqual(conditional, ["", '"v1"']);
  } finally {
    await poller.stop();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
});

test("5xx responses back off exponentially and reset after success", async () => {
  let clock = 2_000_000_000_000;
  let calls = 0;
  const server = http2.createServer((_request, responseStream) => {
    calls += 1;
    if (calls <= 2) {
      responseStream.writeHead(500, { "content-type": "text/plain" });
      responseStream.end("boom");
      return;
    }
    responseStream.writeHead(200, { "content-type": "application/json" });
    responseStream.end(JSON.stringify({ items: [{ id: 1 }] }));
  });
  const port = await listenHttp2(server);
  const poller = new FastPoller({
    url: `http://127.0.0.1:${port}/items`,
    intervalMs: 500,
    backoffBaseMs: 1_000,
    backoffMaxMs: 4_000,
    now: () => clock,
  });
  try {
    const first = await poller.pollOnce();
    assert.equal(first.status, 500);
    assert.equal(first.error, "HTTP 500");
    assert.equal(first.nextPollAt, new Date(clock + 1_000).toISOString());
    clock += 1_000;
    const second = await poller.pollOnce();
    assert.equal(second.nextPollAt, new Date(clock + 2_000).toISOString());
    clock += 2_000;
    const recovered = await poller.pollOnce();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.error, null);
    assert.equal(calls, 3);
  } finally {
    await poller.stop();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
});

test("onPoll and onError hooks observe results and transport failures", async () => {
  let clock = 2_100_000_000_000;
  const polled = [];
  const errors = [];
  let fail = true;
  const transport = {
    async request() {
      if (fail) throw new Error("offline");
      return response(JSON.stringify({ items: [{ id: 1 }] }), "application/json");
    },
    async close() {},
  };
  const poller = new FastPoller({
    url: "http://127.0.0.1/items",
    intervalMs: 500,
    backoffBaseMs: 750,
    now: () => clock,
    transport,
    onPoll: (result, snapshot) =>
      polled.push({
        status: result.status,
        error: result.error,
        rows: snapshot?.rows.length ?? -1,
      }),
    onError: (error) => errors.push(error.message),
  });
  try {
    const failed = await poller.pollOnce();
    assert.equal(failed.status, null);
    assert.equal(failed.error, "offline");
    assert.deepEqual(errors, ["offline"]);
    clock += 750;
    fail = false;
    const ok = await poller.pollOnce();
    assert.equal(ok.status, 200);
    assert.equal(polled.length, 2);
    assert.equal(polled[0].error, "offline");
    assert.equal(polled[1].rows, 1);
  } finally {
    await poller.stop();
  }
});
