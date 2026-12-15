// The patches mount over real loopback HTTP, plus the pure resolver: slug rule, traversal
// (plain, encoded, absolute, symlink-escape), content types, index default, no listing, dotfiles.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PATCH_DIRECTORY_NAME,
  PATCH_ROUTE_SEGMENT,
  contentTypeForPatch,
  isValidPatchSlug,
  resolvePatchFile,
  startPatchesServer,
} from "../dist/patches-server.js";

const OUTSIDE_SECRET = "outside-the-root-secret";

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "patches-"));
  const root = join(dataDirectory, PATCH_DIRECTORY_NAME);
  const slug = "my-page_1";
  const dir = join(root, slug);
  await mkdir(join(dir, "sub"), { recursive: true });
  await mkdir(join(root, "no-index"), { recursive: true });
  await writeFile(join(dir, "index.html"), "<h1>fixture home</h1>\n");
  await writeFile(join(dir, "app.js"), "export const x = 1;\n");
  await writeFile(join(dir, "style.css"), "body { color: red; }\n");
  await writeFile(join(dir, "data.json"), '{"ok":true}\n');
  await writeFile(join(dir, "note.txt"), "plain text\n");
  await writeFile(join(dir, "sub", "page.html"), "<p>sub page</p>\n");
  await writeFile(join(dir, ".hidden"), "dotfile body\n");
  await writeFile(join(dataDirectory, "secret.txt"), OUTSIDE_SECRET);
  const outsideDir = join(dataDirectory, "outside");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "escaped.html"), OUTSIDE_SECRET);
  await symlink(join(outsideDir, "escaped.html"), join(dir, "link-out.html"));
  await symlink(outsideDir, join(root, "escape-slug"));
  const server = await startPatchesServer({ dataDirectory });
  const base = `${server.origin}/${PATCH_ROUTE_SEGMENT}`;
  return {
    dataDirectory,
    root,
    slug,
    server,
    base,
    async cleanup() {
      await server.close();
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
}

test("slug rule: accept/reject table", () => {
  const accepted = ["a", "1", "ab", "a-b", "a_b", "a1-b_2", "0abc", "a".repeat(64)];
  const rejected = [
    "",
    "-a",
    "_a",
    "a-",
    "a_",
    "A",
    "aB",
    "a b",
    "a/b",
    "a.b",
    "..",
    ".a",
    "a".repeat(65),
    "é",
    "a!",
  ];
  for (const slug of accepted) assert.equal(isValidPatchSlug(slug), true, `accept ${slug}`);
  for (const slug of rejected) assert.equal(isValidPatchSlug(slug), false, `reject ${slug}`);
});

test("content types by extension", () => {
  const table = {
    "x.html": "text/html; charset=utf-8",
    "x.css": "text/css; charset=utf-8",
    "x.js": "text/javascript; charset=utf-8",
    "x.mjs": "text/javascript; charset=utf-8",
    "x.json": "application/json; charset=utf-8",
    "x.svg": "image/svg+xml; charset=utf-8",
    "x.png": "image/png",
    "x.jpg": "image/jpeg",
    "x.webp": "image/webp",
    "x.woff2": "font/woff2",
    "x.ico": "image/x-icon",
    "x.txt": "text/plain; charset=utf-8",
    "x.HTML": "text/html; charset=utf-8",
    "x.bin": "application/octet-stream",
  };
  for (const [file, type] of Object.entries(table))
    assert.equal(contentTypeForPatch(file), type, file);
});

test("resolver: traversal attempts never resolve outside the slug directory", async () => {
  const f = await fixture();
  try {
    const attempts = [
      `/${PATCH_ROUTE_SEGMENT}/../secret.txt`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/../../secret.txt`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/%2e%2e%2fsecret.txt`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/..%2fsecret.txt`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/%2e%2e%5csecret.txt`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1//etc/passwd`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/%2fetc%2fpasswd`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/link-out.html`,
      `/${PATCH_ROUTE_SEGMENT}/escape-slug/escaped.html`,
      `/${PATCH_ROUTE_SEGMENT}/my-page_1/.hidden`,
      `/${PATCH_ROUTE_SEGMENT}/missing-slug/`,
      `/${PATCH_ROUTE_SEGMENT}/no-index/`,
    ];
    for (const path of attempts) {
      const resolved = await resolvePatchFile(f.root, path);
      assert.notEqual(resolved.status, 200, path);
      assert.ok(resolved.status === 400 || resolved.status === 404, path);
    }
    const badSlug = await resolvePatchFile(f.root, `/${PATCH_ROUTE_SEGMENT}/Bad_Slug!/`);
    assert.equal(badSlug.status, 400);
    const good = await resolvePatchFile(f.root, `/${PATCH_ROUTE_SEGMENT}/my-page_1/`);
    assert.equal(good.status, 200);
    assert.match(await readText(good.file), /fixture home/);
  } finally {
    await f.cleanup();
  }
});

async function readText(path) {
  const { readFile } = await import("node:fs/promises");
  return readFile(path, "utf8");
}

test("serves a fixture patch over real loopback HTTP", async () => {
  const f = await fixture();
  try {
    const home = await fetch(`${f.base}/${f.slug}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(home.headers.get("cache-control"), "no-store");
    assert.match(await home.text(), /fixture home/);

    const bare = await fetch(`${f.base}/${f.slug}`);
    assert.equal(bare.status, 200);
    assert.match(await bare.text(), /fixture home/);

    const js = await fetch(`${f.base}/${f.slug}/app.js`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");

    const json = await fetch(`${f.base}/${f.slug}/data.json`);
    assert.equal(json.headers.get("content-type"), "application/json; charset=utf-8");

    const sub = await fetch(`${f.base}/${f.slug}/sub/page.html`);
    assert.equal(sub.status, 200);
    assert.match(await sub.text(), /sub page/);

    const head = await fetch(`${f.base}/${f.slug}/`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const post = await fetch(`${f.base}/${f.slug}/`, { method: "POST" });
    assert.equal(post.status, 405);
  } finally {
    await f.cleanup();
  }
});

test("never lists a directory and refuses dotfiles, escapes and missing patches", async () => {
  const f = await fixture();
  try {
    for (const path of [
      `${f.base}/`,
      `${f.base}/${f.slug}/sub/`,
      `${f.base}/${f.slug}/.hidden`,
      `${f.base}/no-index/`,
      `${f.base}/no-such-slug/`,
      `${f.base}/${f.slug}/link-out.html`,
      `${f.base}/escape-slug/escaped.html`,
      `${f.base}/${f.slug}/%2e%2e%2fsecret.txt`,
      `${f.base}/${f.slug}/..%2fsecret.txt`,
      `${f.base}/${f.slug}/missing.txt`,
    ]) {
      const res = await fetch(path);
      assert.ok(res.status === 400 || res.status === 404, `${path} -> ${res.status}`);
      const body = await res.text();
      assert.doesNotMatch(body, /outside-the-root-secret/, path);
      assert.doesNotMatch(body, /dotfile body/, path);
      assert.doesNotMatch(body, /fixture home/, path);
    }
    const noIndex = await fetch(`${f.base}/no-index/`);
    assert.match(await noIndex.text(), /no index\.html/);
    // fetch cannot set Host (a forbidden header), so ask through node:http with a foreign Host.
    const { get: httpGet } = await import("node:http");
    const badHostStatus = await new Promise((resolveStatus, rejectStatus) => {
      const req = httpGet(
        {
          host: "127.0.0.1",
          port: f.server.port,
          path: `${f.base.replace(f.server.origin, "")}/${f.slug}/`,
          headers: { host: `example.com:${f.server.port}` },
        },
        (res) => resolveStatus(res.statusCode),
      );
      req.on("error", rejectStatus);
    });
    assert.equal(badHostStatus, 403);
  } finally {
    await f.cleanup();
  }
});

/** One raw HTTP request, so Fetch Metadata headers reach the server exactly as written. */
async function rawRequest(url, { method = "GET", headers = {} } = {}) {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

test("a programmatic open loads the patch; every other cross-site shape is still refused", async () => {
  const f = await fixture();
  try {
    const page = `${f.base}/${f.slug}/`;
    // What a browser sends for a programmatic tab open (CDP navigation): cross-site,
    // top-level navigate. Curl and omnibox typing never send this, which hid the 403.
    const opened = await rawRequest(page, {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    });
    assert.equal(opened.status, 200, "the agent can open the patch it just built");
    assert.match(opened.body, /fixture home/);
    // A fetch/XHR load from another site is not a navigation.
    assert.equal(
      (
        await rawRequest(page, {
          headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
        })
      ).status,
      403,
    );
    // A cross-site POST is a mutation, not a page load: refused by the guard, never served.
    assert.equal(
      (
        await rawRequest(page, {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
        })
      ).status,
      403,
    );
    // A navigation to a foreign Host is refused before the allowance applies.
    assert.equal(
      (
        await rawRequest(page, {
          headers: {
            host: `example.com:${f.server.port}`,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
          },
        })
      ).status,
      403,
    );
    // The navigation allowance never reaches the api routes on the same origin: a cross-site
    // navigate GET to watchers is refused by the guard before the api handler runs.
    assert.equal(
      (
        await rawRequest(`${f.server.origin}/patches/api/watchers`, {
          headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
        })
      ).status,
      403,
    );
    // Same-origin writes still hit the read-only wall, guard and server alike.
    assert.equal((await fetch(page, { method: "POST" })).status, 405);
    assert.equal(
      (
        await rawRequest(page, {
          method: "POST",
          headers: {
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "cors",
            "content-type": "text/plain",
          },
        })
      ).status,
      415,
      "a same-origin form-shaped post is refused by the guard before the 405",
    );
  } finally {
    await f.cleanup();
  }
});
