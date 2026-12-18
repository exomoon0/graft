import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

const store = { "private-network": false, "private-network-ports": [] };
globalThis.chrome = { storage: { local: { get: async (key) => ({ [key]: store[key] }) } } };
const { fetchCall } = await import("../dist/native-browser-fetch.js");
const { SITE_HEALTH_WINDOW, recordSiteHealth, resetSiteHealth, siteHealthKey, siteHealthSnapshot } =
  await import("../dist/site-health.js");
const { healthTurn } = await import("../dist/engine-health.js");

test("raw counters classify success, 429 and errors with a median latency", () => {
  resetSiteHealth();
  assert.equal(siteHealthKey("https://www.Shop.Example/a?q=1"), "shop.example");
  assert.equal(siteHealthKey("http://127.0.0.1:8080/api"), "127.0.0.1:8080");
  assert.equal(siteHealthKey("file:///tmp/x"), undefined);
  recordSiteHealth({ url: "https://www.shop.example/a", status: 200, latencyMs: 10 });
  recordSiteHealth({ url: "https://shop.example/b", status: 429, latencyMs: 40 });
  recordSiteHealth({ url: "https://shop.example/c", status: 500, latencyMs: 30 });
  recordSiteHealth({ url: "https://shop.example/d", status: null, latencyMs: 20 });
  recordSiteHealth({ url: "https://other.example/x", status: 204, latencyMs: 99 });
  const rows = siteHealthSnapshot();
  assert.deepEqual(rows, [
    {
      site: "other.example",
      samples: 1,
      successCount: 1,
      rateLimitCount: 0,
      errorCount: 0,
      medianLatencyMs: 99,
    },
    {
      site: "shop.example",
      samples: 4,
      successCount: 1,
      rateLimitCount: 1,
      errorCount: 2,
      medianLatencyMs: 25,
    },
  ]);
});

test("the recent window is bounded per site", () => {
  resetSiteHealth();
  for (let index = 0; index < SITE_HEALTH_WINDOW + 5; index++)
    recordSiteHealth({
      url: "https://window.example/",
      status: index === 0 ? 500 : 200,
      latencyMs: index,
    });
  const [row] = siteHealthSnapshot();
  assert.equal(row.samples, SITE_HEALTH_WINDOW);
  assert.equal(row.successCount, SITE_HEALTH_WINDOW);
  assert.equal(row.errorCount, 0, "the oldest error fell out of the recent window");
});

test("browser.fetch records raw outcomes at the fetch boundary", async () => {
  resetSiteHealth();
  const server = createServer((req, res) => {
    if (req.url === "/429") return res.writeHead(429).end("slow down");
    if (req.url === "/500") return res.writeHead(500).end("broken");
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await fetchCall({ fetch: { url: `${base}/ok` } });
    await fetchCall({ fetch: { url: `${base}/429`, as: "text" } });
    await fetchCall({ fetch: { url: `${base}/500`, as: "text" } });
  } finally {
    server.close();
  }
  const row = siteHealthSnapshot().find((item) => item.site === `127.0.0.1:${port}`);
  assert.equal(row.samples, 3);
  assert.equal(row.successCount, 1);
  assert.equal(row.rateLimitCount, 1);
  assert.equal(row.errorCount, 1);
  assert.ok(row.medianLatencyMs >= 0);
});

test("the engine health turn carries the same raw snapshot", async () => {
  resetSiteHealth();
  recordSiteHealth({ url: "https://health.example/", status: 200, latencyMs: 12 });
  const result = await healthTurn({ nonce: "n1" });
  assert.deepEqual(result.siteHealth, siteHealthSnapshot());
  assert.equal(result.siteHealth[0].site, "health.example");
});
