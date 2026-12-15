// The shipped watcher-dashboard example Patch, served by the real patches server
// with fake daemon api deps: index/static files, the two api calls the page makes,
// and the escaping/safety surface of its script. No live site is touched.
import assert from "node:assert/strict";
import { request } from "node:http";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startPatchesServer } from "../dist/patches-server.js";
// The example helpers themselves are exercised in scripts/patches-design.test.mjs:
// a daemon test may not import across its package boundary to reach examples/.

const EXAMPLE = fileURLToPath(
  new URL("../../../examples/patches/watcher-dashboard", import.meta.url),
);
const SLUG = "watcher-dashboard";
const EVIL = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

const OPS = [{ id: "list-items", kind: "http", source: "api", method: "GET", path: "/api/items" }];

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "patches-example-"));
  await cp(EXAMPLE, join(dataDirectory, "patches", SLUG), { recursive: true });
  const calls = [];
  const watcherQueries = [];
  const server = await startPatchesServer({
    dataDirectory,
    api: {
      readOps: async () => OPS,
      callSite: async (site, operation, params) => {
        calls.push({ site, operation, params });
        return {
          rows: [
            { title: EVIL, price: 42 },
            { name: "Widget", id: "w-1" },
          ],
        };
      },
      watchers: (query) => {
        watcherQueries.push(query);
        return [
          {
            routineId: "r1",
            title: EVIL,
            enabled: true,
            nextDueAt: "2026-12-15T09:00:00.000Z",
            updatedAt: "2026-12-14T00:00:00.000Z",
            latest: { price: 42, note: EVIL },
            history: [{ field: "price", valueNum: 42 }],
          },
        ];
      },
    },
  });
  return {
    server,
    calls,
    watcherQueries,
    async cleanup() {
      await server.close();
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
}

function http(port, { method = "GET", path, headers = {}, body } = {}) {
  return new Promise((resolveReq, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolveReq({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("the server serves the example index and static assets with patch headers", async () => {
  const f = await fixture();
  try {
    const home = await fetch(`${f.server.origin}/patches/${SLUG}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(home.headers.get("x-content-type-options"), "nosniff");
    const html = await home.text();
    assert.match(html, /Watcher Dashboard/);
    assert.match(html, /id="watchers-list"/);
    assert.match(html, /id="items-list"/);
    assert.match(html, /aria-live="polite"/);

    const js = await fetch(`${f.server.origin}/patches/${SLUG}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type"), /javascript/);
    assert.match(await js.text(), /\/patches\/api\/site-call/);

    const css = await fetch(`${f.server.origin}/patches/${SLUG}/style.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    assert.match(await css.text(), /prefers-color-scheme/);

    const post = await fetch(`${f.server.origin}/patches/${SLUG}/`, { method: "POST" });
    assert.equal(post.status, 405, "the example mount stays read-only");
  } finally {
    await f.cleanup();
  }
});

test("the api calls the example makes run against fake daemon responses", async () => {
  const f = await fixture();
  try {
    const sameOrigin = { "sec-fetch-site": "same-origin", "content-type": "application/json" };
    // Exactly the page's site-call: relative path, JSON {site, operation, params}.
    const siteCall = await http(f.server.port, {
      method: "POST",
      path: "/patches/api/site-call",
      headers: sameOrigin,
      body: JSON.stringify({ site: "example.com", operation: "list-items", params: {} }),
    });
    assert.equal(siteCall.status, 200);
    const parsed = JSON.parse(siteCall.text);
    assert.deepEqual(f.calls, [{ site: "example.com", operation: "list-items", params: {} }]);
    assert.equal(parsed.provenance.effect, "read");
    assert.equal(parsed.data.rows.length, 2);
    assert.equal(parsed.data.rows[0].title, EVIL);

    const watchers = await http(f.server.port, {
      path: "/patches/api/watchers?lastN=10",
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.equal(watchers.status, 200);
    assert.deepEqual(f.watcherQueries, [{ lastN: 10 }]);
    const views = JSON.parse(watchers.text).watchers;
    assert.equal(views[0].latest.price, 42);
    assert.equal(views[0].latest.note, EVIL);
  } finally {
    await f.cleanup();
  }
});

test("the example script has no forbidden fetch or HTML-injection surface", async () => {
  const js = await readFile(join(EXAMPLE, "app.js"), "utf8");
  const html = await readFile(join(EXAMPLE, "index.html"), "utf8");
  for (const forbidden of ["innerHTML", "outerHTML", "document.write", "eval(", "new Function"]) {
    assert.doesNotMatch(
      js,
      new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      forbidden,
    );
    assert.doesNotMatch(
      html,
      new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      forbidden,
    );
  }
  // Every fetch is a relative same-origin api path; nothing absolute is fetched.
  const targets = [...js.matchAll(/fetch\(\s*["']([^"']+)["']/g)].map((match) => match[1]);
  assert.deepEqual(targets.sort(), ["/patches/api/site-call", "/patches/api/watchers?lastN=10"]);
  for (const target of targets) assert.equal(target.startsWith("http"), false, target);
  assert.match(js, /textContent/);
  // The example's own placeholder is documented as editable, not fetched blindly.
  assert.match(js, /export const SITE = "example\.com"/);
  assert.match(js, /export const OPERATION = "list-items"/);
});
