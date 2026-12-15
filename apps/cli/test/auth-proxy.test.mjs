// graft auth-proxy: the four security locks (allowlist, Bearer token, read-only default,
// 127.0.0.1-only with no CORS headers and Set-Cookie stripped), exercised against a stub
// upstream sender — no browser is launched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  hostAllowed,
  makeTokenAuthorizer,
  parseAllowlist,
  proxyCell,
  startAuthProxy,
  targetUrlOf,
} from "../dist/auth-proxy.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const TOKEN = "good-token";

function stubSender(calls = []) {
  return async (request) => {
    calls.push(request);
    return {
      status: 200,
      headers: {
        "content-type": "application/json",
        "set-cookie": "session=secret-value; HttpOnly",
        "access-control-allow-origin": "*",
        "x-custom": "kept",
      },
      base64: Buffer.from(JSON.stringify({ ok: true, url: request.url })).toString("base64"),
    };
  };
}

async function startProxy(t, options = {}) {
  const calls = [];
  const server = await startAuthProxy({
    allow: parseAllowlist("example.com,*.api.example.com"),
    send: stubSender(calls),
    authorize: async (token) => token === TOKEN,
    port: 0,
    ...options,
  });
  t.after(() => server.close());
  return { server, calls };
}

function proxied(server, path, init = {}) {
  return fetch(`${server.url}/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
}

test("allowlist: empty, missing and wildcard-all are refused with a clear error", () => {
  for (const bad of [undefined, "", "  ", ",", "*"]) {
    assert.throws(() => parseAllowlist(bad), /--allow/, String(bad));
  }
  assert.throws(() => parseAllowlist("*,example.com"), /\*/);
  assert.throws(() => parseAllowlist("https://example.com"), /Invalid --allow entry/);
  assert.throws(() => parseAllowlist("example.com:8443"), /Invalid --allow entry/);
  assert.throws(() => parseAllowlist("exam*ple.com"), /Invalid --allow entry/);
  assert.throws(() => parseAllowlist("*. "), /Invalid --allow entry/);
});

test("allowlist: normalised, exact hosts and *.subdomains (apex excluded)", () => {
  const allow = parseAllowlist("Example.COM., *.API.example.com, example.com");
  assert.deepEqual(allow, ["example.com", "*.api.example.com"]);
  assert.equal(hostAllowed("example.com", allow), true);
  assert.equal(hostAllowed("EXAMPLE.com.", allow), true);
  assert.equal(hostAllowed("www.example.com", allow), false);
  assert.equal(hostAllowed("api.example.com", allow), false, "*.api.example.com excludes apex");
  assert.equal(hostAllowed("v1.api.example.com", allow), true);
  assert.equal(hostAllowed("deep.v1.api.example.com", allow), true);
  assert.equal(hostAllowed("example.com.evil.com", allow), false);
  assert.equal(hostAllowed("notexample.com", allow), false);
});

test("target addressing: plain path, percent-encoded, absolute-form and header", () => {
  assert.equal(targetUrlOf("/https://example.com/a?b=1", {}).href, "https://example.com/a?b=1");
  const encoded = targetUrlOf(`/${encodeURIComponent("https://example.com/a?b=1&c=2")}`, {});
  assert.equal(encoded.href, "https://example.com/a?b=1&c=2");
  assert.equal(targetUrlOf("https://example.com/a", {}).hostname, "example.com");
  assert.equal(
    targetUrlOf("/other", { "x-graft-target-url": "https://example.com/h" }).href,
    "https://example.com/h",
  );
  assert.equal(targetUrlOf("/just-a-path", {}), undefined);
  assert.equal(targetUrlOf("/ftp://example.com/a", {}), undefined);
  assert.equal(targetUrlOf("/https://user:pass@example.com/a", {}), undefined);
});

test("the browser cell goes through browser.fetch with cookies and the raw request", () => {
  const cell = proxyCell({
    method: "POST",
    url: "https://example.com/api",
    headers: { "content-type": "application/json" },
    body: '{"a":1}',
  });
  assert.match(cell, /browser\.fetch\("https:\/\/example\.com\/api"/);
  assert.match(cell, /"credentials":"include"/);
  assert.match(cell, /"as":"base64"/);
  assert.match(cell, /"method":"POST"/);
});

test("token authorizer: store verifier and env token, constant-time env compare", async () => {
  const authorize = makeTokenAuthorizer(
    async (token) => (token === "store-token" ? "client-a" : undefined),
    "env-token",
  );
  assert.equal(await authorize("store-token"), true);
  assert.equal(await authorize("env-token"), true);
  assert.equal(await authorize("wrong"), false);
  assert.equal(await authorize(""), false);
});

test("lock 2: 401 without a token and with a bad token, sender never called", async (t) => {
  const { server, calls } = await startProxy(t);
  const none = await fetch(`${server.url}/https://example.com/api`);
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate") ?? "", /Bearer/);
  const bad = await fetch(`${server.url}/https://example.com/api`, {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(bad.status, 401);
  assert.equal(calls.length, 0);
});

test("lock 1: a host off the allowlist is 403 and never reaches Chrome", async (t) => {
  const { server, calls } = await startProxy(t);
  const denied = await proxied(server, "https://other.example.net/api");
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /not on this proxy's --allow list/);
  const apex = await proxied(server, "https://api.example.com/api");
  assert.equal(apex.status, 403, "*.api.example.com does not include the apex");
  assert.equal(calls.length, 0);
});

test("lock 3: writes are 403 read-only, and allowed with --allow-write", async (t) => {
  const { server, calls } = await startProxy(t);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const denied = await proxied(server, "https://example.com/api", { method, body: "{}" });
    assert.equal(denied.status, 403, method);
  }
  assert.equal(calls.length, 0);

  const writable = await startProxy(t, { allowWrite: true });
  const allowed = await proxied(writable.server, "https://example.com/api", {
    method: "POST",
    headers: { "content-type": "application/json", "x-graft-token": "should-not-forward" },
    body: '{"a":1}',
  });
  assert.equal(allowed.status, 200);
  assert.equal(writable.calls.length, 1);
  assert.equal(writable.calls[0].method, "POST");
  assert.equal(writable.calls[0].body, '{"a":1}');
  assert.equal(writable.calls[0].headers.authorization, undefined, "proxy token never forwarded");
  assert.equal(writable.calls[0].headers["x-graft-token"], undefined);
});

test("lock 4: 127.0.0.1 only, no CORS headers anywhere, Set-Cookie stripped", async (t) => {
  const { server } = await startProxy(t);
  assert.equal(server.host, "127.0.0.1");
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const ok = await proxied(server, "https://example.com/api");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("set-cookie"), null);
  assert.equal(ok.headers.get("access-control-allow-origin"), null);
  for (const name of ok.headers.keys()) assert.doesNotMatch(name, /^access-control-/i);
  assert.deepEqual(await ok.json(), { ok: true, url: "https://example.com/api" });

  const denied = await fetch(`${server.url}/https://example.com/api`);
  assert.equal(denied.status, 401);
  for (const name of denied.headers.keys()) assert.doesNotMatch(name, /^access-control-/i);
  await denied.text();
});

test("a read through the proxy reaches the stub with method, URL and safe headers", async (t) => {
  const { server, calls } = await startProxy(t);
  const response = await proxied(server, "https://v1.api.example.com/items?q=lamp", {
    headers: { accept: "application/json", cookie: "session=caller-supplied" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-custom"), "kept");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://v1.api.example.com/items?q=lamp");
  assert.equal(calls[0].headers.accept, "application/json");
  assert.equal(calls[0].headers.cookie, undefined, "caller cookies never override Chrome's");
  assert.equal(calls[0].body, undefined);
});

test("graft compile refuses an unknown --lang before touching any site", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-auth-proxy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { status, stderr } = spawnSync(
    process.execPath,
    [cli, "compile", "example.com", "--lang", "ruby"],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "sites"),
      },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /Invalid --lang: ruby/);
});

test("graft compile --lang py writes a Python SDK; the default still writes TypeScript", async (t) => {
  const { buildSiteModel, parseCapture, saveModel } = await import("@browserkit/tools/site-to-api");
  const home = await mkdtemp(join(tmpdir(), "graft-compile-lang-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const entry = (path, body) => ({
    startedDateTime: new Date().toISOString(),
    _resourceType: "xhr",
    request: {
      method: "GET",
      url: `https://shop.example${path}`,
      headers: [{ name: "accept", value: "application/json" }],
    },
    response: {
      status: 200,
      headers: [{ name: "content-type", value: "application/json" }],
      content: { mimeType: "application/json", text: JSON.stringify(body) },
    },
  });
  const har = JSON.stringify({
    log: {
      version: "1.2",
      entries: [
        entry("/api/items?q=lamp", { items: [{ id: 1, name: "lamp" }] }),
        entry("/api/items/7", { id: 7, name: "shade" }),
      ],
    },
  });
  process.env.SITE_TO_API_HOME = join(home, "site-to-api");
  const { model } = await buildSiteModel(parseCapture(har, "flow"), { site: "shop.example" });
  await saveModel(model);
  delete process.env.SITE_TO_API_HOME;

  const env = {
    ...process.env,
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "site-to-api"),
  };
  const run = (args) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000, env });

  const pyOut = join(home, "py");
  const py = run(["compile", "shop.example", "--lang", "py", "--out", pyOut]);
  assert.equal(py.status, 0, py.stderr);
  const source = await readFile(join(pyOut, "shop.example.py"), "utf8");
  assert.match(source, /from urllib\.request import Request, urlopen/);
  assert.match(source, /graft auth-proxy/);
  assert.doesNotMatch(source, /graft_mcp_[A-Za-z0-9]/);

  const tsOut = join(home, "ts");
  const ts = run(["compile", "shop.example", "--out", tsOut]);
  assert.equal(ts.status, 0, ts.stderr);
  assert.match(await readFile(join(tsOut, "shop.example.ts"), "utf8"), /graft rest/);
  assert.match(await readFile(join(tsOut, "shop.example.d.ts"), "utf8"), /export declare function/);
});

test("graft auth-proxy without --allow refuses to start", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-auth-proxy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { status, stderr } = spawnSync(process.execPath, [cli, "auth-proxy"], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      GRAFT_DATA_DIR: join(home, "data"),
      SITE_TO_API_HOME: join(home, "sites"),
    },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /--allow/);
});
