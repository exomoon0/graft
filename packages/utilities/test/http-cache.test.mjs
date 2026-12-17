import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpCache, fetchCached } from "../dist/index.js";
function listening(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
function closeServer(server) {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}
function fixtureServer() {
  const hits = [];
  let port = 0;
  const server = createServer((request, response) => {
    hits.push({ path: request.url ?? "", headers: request.headers });
    const path = request.url ?? "/";
    if (path === "/fresh") {
      response.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "max-age=60",
        etag: '"fresh-1"',
      });
      response.end(JSON.stringify({ value: 1 }));
      return;
    }
    if (path === "/etag") {
      if (request.headers["if-none-match"] === '"etag-1"') {
        response.writeHead(304, { "cache-control": "max-age=60", etag: '"etag-1"' });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "max-age=0",
        etag: '"etag-1"',
      });
      response.end(JSON.stringify({ value: 2 }));
      return;
    }
    if (path === "/vary") {
      const language = String(request.headers["accept-language"] ?? "none");
      response.writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
        vary: "accept-language",
      });
      response.end(`lang:${language}`);
      return;
    }
    if (path === "/nostore") {
      response.writeHead(200, { "cache-control": "no-store" });
      response.end("never");
      return;
    }
    if (path === "/cookie") {
      response.writeHead(200, {
        "cache-control": "max-age=60",
        "set-cookie": "sid=abc; Path=/",
      });
      response.end("cookie");
      return;
    }
    if (path === "/swr") {
      if (request.headers["if-none-match"] === '"swr-1"') {
        response.writeHead(304, { "cache-control": "max-age=60", etag: '"swr-1"' });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "max-age=0, stale-while-revalidate=60",
        etag: '"swr-1"',
      });
      response.end("swr-body");
      return;
    }
    response.writeHead(200, { "cache-control": "max-age=120" });
    response.end(`body:${path}`);
  });
  return {
    server,
    hits,
    url: (path) => `http://127.0.0.1:${port}${path}`,
  };
}
test("a fresh max-age response is served from cache without a second request", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = (path) => `http://127.0.0.1:${port}${path}`;
  const cache = new HttpCache({ path: ":memory:" });
  try {
    const first = await cache.fetch(url("/fresh"));
    assert.equal(first.fromCache, false);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json(), { value: 1 });
    assert.equal(first.stored, true);
    const second = await cache.fetch(url("/fresh"));
    assert.equal(second.fromCache, true);
    assert.equal(second.stale, false);
    assert.equal(second.text(), JSON.stringify({ value: 1 }));
    assert.equal(fixture.hits.length, 1);
    assert.equal(cache.stats().entries, 1);
    assert.equal(cache.stats().fresh, 1);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("a stale ETag entry revalidates with If-None-Match and serves 304", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = `http://127.0.0.1:${port}/etag`;
  const cache = new HttpCache({ path: ":memory:" });
  try {
    const first = await cache.fetch(url);
    assert.equal(first.fromCache, false);
    const second = await cache.fetch(url);
    assert.equal(second.fromCache, true);
    assert.equal(second.revalidated, true);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json(), { value: 2 });
    assert.equal(fixture.hits.length, 2);
    assert.equal(fixture.hits[1]?.headers["if-none-match"], '"etag-1"');
    const third = await cache.fetch(url);
    assert.equal(third.fromCache, true);
    assert.equal(third.revalidated, false);
    assert.equal(fixture.hits.length, 2);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("Vary keeps one variant per request header value", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = `http://127.0.0.1:${port}/vary`;
  const cache = new HttpCache({ path: ":memory:" });
  try {
    const en = await cache.fetch(url, { headers: { "accept-language": "en-IN" } });
    assert.equal(en.text(), "lang:en-IN");
    const hi = await cache.fetch(url, { headers: { "accept-language": "hi-IN" } });
    assert.equal(hi.text(), "lang:hi-IN");
    const enAgain = await cache.fetch(url, { headers: { "accept-language": "en-IN" } });
    assert.equal(enAgain.text(), "lang:en-IN");
    assert.equal(enAgain.fromCache, true);
    assert.equal(fixture.hits.length, 2);
    const entries = cache.entries({ url });
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0]?.vary, ["accept-language"]);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("no-store and Set-Cookie responses are never cached", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const cache = new HttpCache({ path: ":memory:" });
  try {
    await cache.fetch(`http://127.0.0.1:${port}/nostore`);
    await cache.fetch(`http://127.0.0.1:${port}/nostore`);
    assert.equal(fixture.hits.length, 2);
    await cache.fetch(`http://127.0.0.1:${port}/cookie`);
    await cache.fetch(`http://127.0.0.1:${port}/cookie`);
    assert.equal(fixture.hits.length, 4);
    assert.equal(cache.stats().entries, 0);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("stale-while-revalidate serves the stale body and refreshes in the background", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = `http://127.0.0.1:${port}/swr`;
  const cache = new HttpCache({ path: ":memory:" });
  try {
    await cache.fetch(url);
    const stale = await cache.fetch(url);
    assert.equal(stale.fromCache, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.warning, "stale-while-revalidate");
    assert.equal(stale.text(), "swr-body");
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    const refreshed = await cache.fetch(url);
    assert.equal(refreshed.fromCache, true);
    assert.equal(refreshed.stale, false);
    assert.ok(fixture.hits.length >= 2);
    assert.equal(fixture.hits.at(-1)?.headers["if-none-match"], '"swr-1"');
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("entry cap removes the oldest rows and expiry purge empties the cache", async () => {
  let now = 1e6;
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const cache = new HttpCache({ path: ":memory:", maxEntries: 2, clock: () => now });
  try {
    await cache.fetch(`http://127.0.0.1:${port}/one`);
    now += 1e3;
    await cache.fetch(`http://127.0.0.1:${port}/two`);
    now += 1e3;
    await cache.fetch(`http://127.0.0.1:${port}/three`);
    assert.equal(cache.stats().entries, 2);
    const urls = cache.entries().map((entry) => entry.url);
    assert.equal(
      urls.some((entry) => entry.endsWith("/one")),
      false,
    );
    now += 10 * 6e4;
    const purged = cache.cleanup();
    assert.equal(purged.removedExpired, 2);
    assert.equal(cache.stats().entries, 0);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("forceRefresh and delete bypass or drop a stored entry", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = `http://127.0.0.1:${port}/fresh`;
  const cache = new HttpCache({ path: ":memory:" });
  try {
    await cache.fetch(url);
    const forced = await cache.fetch(url, { forceRefresh: true });
    assert.equal(forced.fromCache, false);
    assert.equal(fixture.hits.length, 2);
    assert.equal(cache.delete(url), 1);
    const afterDelete = await cache.fetch(url);
    assert.equal(afterDelete.fromCache, false);
    assert.equal(fixture.hits.length, 3);
    assert.equal(cache.clear(), 1);
    assert.equal(cache.stats().entries, 0);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("a network failure can fall back to a retained stale entry", async () => {
  let now = 1e6;
  let fail = false;
  const fetchImpl = async (input, init) => {
    if (fail) throw new Error("offline");
    return fetch(input, init);
  };
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const url = `http://127.0.0.1:${port}/etag`;
  const cache = new HttpCache({ path: ":memory:", clock: () => now, fetchImpl });
  try {
    await cache.fetch(url);
    now += 1e3;
    fail = true;
    const stale = await cache.fetch(url);
    assert.equal(stale.fromCache, true);
    assert.equal(stale.stale, true);
    assert.match(stale.warning ?? "", /network-error: offline/);
    assert.deepEqual(stale.json(), { value: 2 });
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
test("cache database and directory are private on disk", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-utils-cache-"));
  const path = join(directory, "nested", "http.sqlite");
  const cache = new HttpCache({ path });
  try {
    const mode = statSync(path).mode & 511;
    assert.equal(mode, 384);
  } finally {
    cache.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test("fetchCached wrapper returns parsed JSON from a loopback fixture", async () => {
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const cache = new HttpCache({ path: ":memory:" });
  try {
    const response = await fetchCached(cache, `http://127.0.0.1:${port}/fresh`);
    assert.equal(response.fromCache, false);
    assert.equal(response.json().value, 1);
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});

test("a corrupt database file is quarantined and the cache starts empty", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-utils-cache-"));
  try {
    const path = join(directory, "http.sqlite");
    writeFileSync(path, "not a sqlite database at all");
    const cache = new HttpCache({ path });
    const fixture = fixtureServer();
    const port = await listening(fixture.server);
    try {
      assert.equal(cache.recoveredFromCorruption, true);
      assert.ok(cache.corruptBackupPath && existsSync(cache.corruptBackupPath));
      assert.equal(cache.stats().entries, 0);
      const url = `http://127.0.0.1:${port}/fresh`;
      const first = await cache.fetch(url);
      assert.equal(first.status, 200);
      const second = await cache.fetch(url);
      assert.equal(second.fromCache, true);
    } finally {
      cache.close();
      await closeServer(fixture.server);
      rmSync(directory, { recursive: true, force: true });
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
});

test("byte cap evicts the oldest entries", async () => {
  let now = 1_000_000;
  const fixture = fixtureServer();
  const port = await listening(fixture.server);
  const base = `http://127.0.0.1:${port}`;
  const cache = new HttpCache({ path: ":memory:", maxBytes: 20, clock: () => now });
  try {
    await cache.fetch(`${base}/a`);
    now += 1_000;
    await cache.fetch(`${base}/b`);
    now += 1_000;
    await cache.fetch(`${base}/c`);
    assert.equal(cache.stats().entries, 2);
    assert.equal(
      cache.entries().some((entry) => entry.url.endsWith("/a")),
      false,
    );
  } finally {
    cache.close();
    await closeServer(fixture.server);
  }
});
