// Remote-view tokens, ingress guards and the loopback preview/POST-exchange server: opaque ids in
// paths, viewer tokens only in POST JSON, strict Host/Origin/proxy checks, and a viewer principal
// separate from the core WebSocket token.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  REMOTE_SESSION_KEY_FILE,
  RemoteSessionTokenError,
  createRemoteViewRequestId,
  loadRemoteSessionSecret,
  normalizeRemoteViewBaseUrl,
  remoteViewLink,
  signRemoteSessionToken,
  signViewerSessionToken,
  verifyRemoteSessionToken,
  verifyViewerSessionToken,
} from "../dist/remote-session-token.js";
import {
  bearerToken,
  clientAddress,
  coreIngressRefusal,
  guardRemoteRequest,
  parseProxySecurityConfig,
} from "../dist/trusted-proxy.js";
import {
  REMOTE_VIEW_CONNECTION_FILE,
  startRemoteViewServer,
  viewerPrincipalFromRequest,
} from "../dist/remote-view-preview-server.js";
import { RemoteViewStore } from "../dist/remote-view-store.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const T0 = new Date("2026-12-17T10:00:00.000Z");
const ENTRY = {
  id: "entry-1",
  state: "waiting",
  message: "Please sign in with token=supersecret123",
  kind: "auth",
  since: "2026-12-17T09:59:00.000Z",
  tabId: 12,
  url: "https://user:pass@www.example.com/login?token=urlsecret&session=abc#frag",
  clientInstanceId: "6a1d6f0e-1b2c-4d5e-8f90-112233445566",
  routineTitle: "Sign in <b>now</b>",
};

function mockReq({ method = "GET", headers = {}, remote = "127.0.0.1" } = {}) {
  return {
    method,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    socket: { remoteAddress: remote },
  };
}

function tempDir(t, prefix = "graft-remote-view-") {
  return mkdtemp(join(tmpdir(), prefix)).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function call(base, path, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function serverFixture(t) {
  const dir = await tempDir(t);
  const id = createRemoteViewRequestId();
  const dismissId = createRemoteViewRequestId();
  const expiredId = createRemoteViewRequestId();
  const store = new RemoteViewStore(dir, () => T0.getTime());
  await store.create(ENTRY, id, T0, 60);
  await store.create({ ...ENTRY, id: "entry-2" }, dismissId, T0, 60);
  await store.create({ ...ENTRY, id: "entry-3" }, expiredId, new Date(T0.getTime() - 100_000), 30);
  const env = { GRAFT_REMOTE_SESSION_SECRET: SECRET };
  const server = await startRemoteViewServer({ directory: dir, env, now: () => T0, port: 0 });
  t.after(() => server.close());
  return {
    dir,
    id,
    dismissId,
    expiredId,
    server,
    path: `/remote-view/requests/${id}`,
    origin: new URL(server.url).origin,
  };
}

function exchangeCall(server, path, origin, action) {
  return call(server.url, `${path}/exchange`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
}

test("viewer tokens round-trip, reject tampering/expiry/scope confusion and clamp ttl", () => {
  const requestId = createRemoteViewRequestId();
  assert.match(requestId, /^[A-Za-z0-9_-]{16,64}$/);
  const signed = signViewerSessionToken(SECRET, requestId, { ttlSeconds: 120, now: T0 });
  assert.equal(signed.expiresAt, "2026-12-17T10:02:00.000Z");
  const payload = verifyViewerSessionToken(signed.token, SECRET, T0);
  assert.equal(payload.sub, requestId);
  assert.equal(payload.scope, "remote-view");

  const [prefix, body, sig] = signed.token.split(".");
  assert.throws(
    () => verifyViewerSessionToken(`${prefix}.${body}.${sig.slice(0, -2)}AA`, SECRET, T0),
    RemoteSessionTokenError,
  );
  assert.throws(
    () => verifyViewerSessionToken(signed.token, "different-secret-0000", T0),
    RemoteSessionTokenError,
  );
  assert.throws(
    () => verifyViewerSessionToken(signed.token, SECRET, new Date(T0.getTime() + 121_000)),
    /expired/,
  );
  assert.throws(() => verifyViewerSessionToken("not-a-token", SECRET, T0), /malformed/);
  assert.throws(() => signViewerSessionToken("short", requestId, { now: T0 }), /at least 16/);

  const coreScoped = signRemoteSessionToken({
    secret: SECRET,
    subject: "core-client",
    scope: "core",
    now: T0,
  });
  assert.throws(() => verifyViewerSessionToken(coreScoped.token, SECRET, T0), /scope/);
  assert.throws(
    () => verifyRemoteSessionToken(signed.token, { secret: SECRET, scope: "core", now: T0 }),
    /scope/,
  );
  const viewerAsCore = verifyRemoteSessionToken(coreScoped.token, {
    secret: SECRET,
    scope: "core",
    now: T0,
  });
  assert.equal(viewerAsCore.sub, "core-client");

  const clamped = signViewerSessionToken(SECRET, requestId, { ttlSeconds: 999999, now: T0 });
  assert.equal(clamped.payload.exp - clamped.payload.iat, 3600);
  const short = signViewerSessionToken(SECRET, requestId, { ttlSeconds: 1, now: T0 });
  assert.equal(short.payload.exp - short.payload.iat, 30);
  const future = signViewerSessionToken(SECRET, requestId, {
    now: new Date(T0.getTime() + 120_000),
  });
  assert.throws(() => verifyViewerSessionToken(future.token, SECRET, T0), /future/);
});

test("remote-view links use an opaque path id, never a query token; base URLs are strict", () => {
  const id = createRemoteViewRequestId();
  const link = remoteViewLink("https://graft.example.test/", id);
  assert.equal(link, `https://graft.example.test/remote-view/requests/${id}`);
  assert.ok(!link.includes("?"));
  assert.ok(!link.includes("token"));
  assert.equal(
    normalizeRemoteViewBaseUrl("https://graft.example.test/base/"),
    "https://graft.example.test/base",
  );
  for (const bad of [
    "ftp://graft.example.test",
    "https://user:pass@graft.example.test",
    "https://graft.example.test/?token=1",
    "https://graft.example.test/#frag",
  ])
    assert.throws(() => normalizeRemoteViewBaseUrl(bad), RemoteSessionTokenError);
  assert.throws(() => remoteViewLink("https://graft.example.test", "short"), /request id/);
});

test("session secret loads from env or a private key file created once", async (t) => {
  const dir = await tempDir(t);
  const fromEnv = await loadRemoteSessionSecret(dir, {
    GRAFT_REMOTE_SESSION_SECRET: "env-secret-0123456789",
  });
  assert.equal(fromEnv, "env-secret-0123456789");
  await assert.rejects(
    loadRemoteSessionSecret(dir, { GRAFT_REMOTE_SESSION_SECRET: "short" }),
    /at least 16/,
  );
  const generated = await loadRemoteSessionSecret(dir, {});
  assert.ok(generated.length >= 32);
  const again = await loadRemoteSessionSecret(dir, {});
  assert.equal(again, generated);
  const info = await stat(join(dir, REMOTE_SESSION_KEY_FILE));
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal((await readFile(join(dir, REMOTE_SESSION_KEY_FILE), "utf8")).trim(), generated);
});

test("proxy config parses trusted CIDRs and public host/origin, failing closed on bad values", () => {
  const config = parseProxySecurityConfig({
    GRAFT_TRUSTED_PROXIES: "127.0.0.1, ::1, 10.0.0.0/8, 2001:db8::/32",
    GRAFT_ALLOWED_HOSTS: "graft.example.test, Local.Example.Test:8443",
    GRAFT_PUBLIC_URL: "https://Public.Example.Test/path",
  });
  assert.equal(config.publicOrigin, "https://public.example.test");
  assert.ok(config.allowedHosts.includes("public.example.test"));
  assert.ok(config.allowedHosts.includes("local.example.test:8443"));
  assert.equal(config.trustedProxies.length, 4);
  for (const env of [
    { GRAFT_TRUSTED_PROXIES: "not-an-ip" },
    { GRAFT_TRUSTED_PROXIES: "10.0.0.0/33" },
    { GRAFT_PUBLIC_URL: "ftp://graft.example.test" },
    { GRAFT_PUBLIC_URL: "https://user:pass@graft.example.test" },
    { GRAFT_PUBLIC_URL: "https://graft.example.test/?token=1" },
  ])
    assert.throws(() => parseProxySecurityConfig(env));
});

test("client identity trusts forwarded headers only from configured proxies", () => {
  const config = parseProxySecurityConfig({
    GRAFT_TRUSTED_PROXIES: "127.0.0.1,10.0.0.0/8",
  });
  assert.equal(
    clientAddress(mockReq({ headers: { "x-forwarded-for": "203.0.113.5, 10.0.0.2" } }), config),
    "203.0.113.5",
  );
  assert.equal(
    clientAddress(
      mockReq({ headers: { "x-forwarded-for": "198.51.100.9" }, remote: "203.0.113.9" }),
      config,
    ),
    undefined,
    "forwarded headers from an untrusted peer fail closed",
  );
  assert.equal(
    clientAddress(mockReq({ headers: { "x-forwarded-for": "garbage" } }), config),
    undefined,
  );
  assert.equal(clientAddress(mockReq({ remote: "::ffff:127.0.0.1" }), config), "127.0.0.1");
  assert.equal(clientAddress(mockReq({ remote: "198.51.100.2" }), config), "198.51.100.2");
});

test("viewer request guard checks proxy, Host, Origin, JSON and cross-site navigation", () => {
  const config = parseProxySecurityConfig({
    GRAFT_TRUSTED_PROXIES: "127.0.0.1",
    GRAFT_ALLOWED_HOSTS: "graft.example.test",
    GRAFT_PUBLIC_URL: "https://graft.example.test",
  });
  assert.equal(
    guardRemoteRequest(mockReq({ headers: { host: "graft.example.test" } }), config),
    undefined,
  );
  assert.equal(
    guardRemoteRequest(mockReq({ headers: { host: "evil.example.test" } }), config)?.status,
    421,
  );
  assert.equal(guardRemoteRequest(mockReq({ headers: {} }), config)?.status, 421);
  assert.equal(
    guardRemoteRequest(
      mockReq({
        remote: "203.0.113.9",
        headers: { host: "graft.example.test", "x-forwarded-host": "graft.example.test" },
      }),
      config,
    )?.status,
    403,
    "untrusted proxy headers are refused",
  );
  const trustedHeaders = {
    host: "graft.example.test",
    "x-forwarded-host": "graft.example.test",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "203.0.113.9",
  };
  assert.equal(guardRemoteRequest(mockReq({ headers: trustedHeaders }), config), undefined);
  assert.equal(
    guardRemoteRequest(mockReq({ method: "POST", headers: trustedHeaders }), config)?.status,
    403,
    "mutating request needs Origin",
  );
  assert.equal(
    guardRemoteRequest(
      mockReq({
        method: "POST",
        headers: {
          ...trustedHeaders,
          origin: "https://graft.example.test",
          "content-type": "application/json",
        },
      }),
      config,
    ),
    undefined,
  );
  assert.equal(
    guardRemoteRequest(
      mockReq({
        method: "POST",
        headers: {
          ...trustedHeaders,
          origin: "http://graft.example.test",
          "content-type": "application/json",
        },
      }),
      config,
    )?.status,
    403,
    "scheme mismatch is refused",
  );
  assert.equal(
    guardRemoteRequest(
      mockReq({
        method: "POST",
        headers: {
          ...trustedHeaders,
          origin: "https://graft.example.test",
          "content-type": "text/plain",
        },
      }),
      config,
    )?.status,
    415,
  );
});

test("viewer guard limits cross-site requests to top-level preview navigation", () => {
  const localConfig = parseProxySecurityConfig({ GRAFT_ALLOWED_HOSTS: "graft.example.test" });
  const crossSite = {
    host: "graft.example.test",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  assert.equal(guardRemoteRequest(mockReq({ headers: crossSite }), localConfig)?.status, 403);
  assert.equal(
    guardRemoteRequest(mockReq({ headers: crossSite }), localConfig, {
      allowCrossSiteNavigation: true,
    }),
    undefined,
  );
  assert.equal(
    guardRemoteRequest(
      mockReq({ headers: { ...crossSite, "sec-fetch-dest": "iframe" } }),
      localConfig,
      { allowCrossSiteNavigation: true },
    )?.status,
    403,
  );
  assert.equal(
    guardRemoteRequest(
      mockReq({ method: "POST", headers: { ...crossSite, origin: "https://graft.example.test" } }),
      localConfig,
      { allowCrossSiteNavigation: true },
    )?.status,
    403,
  );
});

test("core ingress keeps browser origins out and enforces allowed hosts for forwarded peers", () => {
  assert.deepEqual(
    coreIngressRefusal(mockReq({ headers: { host: "127.0.0.1:9", origin: "https://x" } }), {}),
    {
      status: 403,
      error: "NATIVE_CLIENT_REQUIRED",
    },
  );
  assert.equal(coreIngressRefusal(mockReq({ headers: { host: "127.0.0.1:9" } }), {}), undefined);
  assert.equal(coreIngressRefusal(mockReq({ headers: { host: "evil.example" } }), {})?.status, 421);
  assert.equal(
    coreIngressRefusal(
      mockReq({ headers: { host: "127.0.0.1:9", "x-forwarded-host": "graft.example.test" } }),
      { GRAFT_ALLOWED_HOSTS: "graft.example.test" },
    )?.status,
    403,
    "untrusted forwarded headers are refused",
  );
  const env = {
    GRAFT_TRUSTED_PROXIES: "127.0.0.1",
    GRAFT_ALLOWED_HOSTS: "graft.example.test",
    GRAFT_PUBLIC_URL: "https://graft.example.test",
  };
  assert.equal(coreIngressRefusal(mockReq({ headers: { host: "127.0.0.1:9" } }), env), undefined);
  assert.equal(
    coreIngressRefusal(
      mockReq({
        headers: { host: "graft.example.test", "x-forwarded-host": "graft.example.test" },
      }),
      env,
    ),
    undefined,
  );
  assert.equal(
    coreIngressRefusal(
      mockReq({ headers: { host: "127.0.0.1:9", "x-forwarded-host": "evil.example" } }),
      env,
    )?.status,
    421,
  );
  assert.equal(
    coreIngressRefusal(mockReq({ headers: { host: "127.0.0.1:9" } }), {
      GRAFT_TRUSTED_PROXIES: "bad",
    })?.status,
    403,
  );
  assert.equal(bearerToken({ authorization: "Bearer abc" }), "abc");
  assert.equal(bearerToken({ authorization: "Basic abc" }), undefined);
});

test("remote-view server serves a redacted preview and blocks cross-site JSON", async (t) => {
  const { dir, id, expiredId, server, path } = await serverFixture(t);
  const connection = JSON.parse(await readFile(join(dir, REMOTE_VIEW_CONNECTION_FILE), "utf8"));
  assert.equal(connection.url, server.url);
  assert.equal(connection.port, server.port);
  assert.equal((await stat(join(dir, REMOTE_VIEW_CONNECTION_FILE))).mode & 0o777, 0o600);

  const html = await call(server.url, path);
  assert.equal(html.status, 200);
  assert.match(html.headers["content-type"], /text\/html/);
  assert.match(html.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(html.headers["cache-control"], "no-store");
  assert.ok(html.text.includes("Sign in &lt;b&gt;now&lt;/b&gt;"));
  assert.ok(html.text.includes("https://www.example.com/login"));
  assert.ok(!html.text.includes("supersecret123"));
  assert.ok(!html.text.includes("urlsecret"));
  assert.ok(!html.text.includes("session=abc"));
  assert.ok(!html.text.includes("<b>now</b>"));

  const preview = await call(server.url, `${path}/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.requestId, id);
  assert.equal(preview.json.status, "pending");
  assert.ok(!preview.text.includes("supersecret123"));
  assert.equal((await call(server.url, "/remote-view/requests/short")).status, 404);
  assert.equal(
    (await call(server.url, `/remote-view/requests/${createRemoteViewRequestId()}`)).status,
    404,
  );
  assert.equal((await call(server.url, `/remote-view/requests/${expiredId}`)).status, 410);

  const crossNav = await call(server.url, path, {
    headers: {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  });
  assert.equal(crossNav.status, 200, "notification top-level navigation can open preview");
  const crossIframe = await call(server.url, path, {
    headers: {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "iframe",
    },
  });
  assert.equal(crossIframe.status, 403);
  const crossJson = await call(server.url, `${path}/preview`, {
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
  });
  assert.equal(crossJson.status, 403);
  assert.equal((await call(server.url, `${path}?token=${SECRET}`)).status, 200);
});

test("remote-view exchange validates the POST and returns a viewer token only in JSON", async (t) => {
  const { id, server, path, origin } = await serverFixture(t);
  const missingOrigin = await call(server.url, `${path}/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "open" }),
  });
  assert.equal(missingOrigin.status, 403);
  const wrongOrigin = await call(server.url, `${path}/exchange`, {
    method: "POST",
    headers: { origin: "https://evil.example.test", "content-type": "application/json" },
    body: JSON.stringify({ action: "open" }),
  });
  assert.equal(wrongOrigin.status, 403);
  const wrongType = await call(server.url, `${path}/exchange`, {
    method: "POST",
    headers: { origin, "content-type": "text/plain" },
    body: JSON.stringify({ action: "open" }),
  });
  assert.equal(wrongType.status, 415);
  const badAction = await exchangeCall(server, path, origin, "run");
  assert.equal(badAction.status, 400);

  const opened = await exchangeCall(server, path, origin, "open");
  assert.equal(opened.status, 200);
  assert.equal(opened.json.ok, true);
  assert.equal(opened.json.action, "open");
  assert.equal(opened.json.tokenType, "Bearer");
  assert.ok(opened.json.sessionToken.startsWith("v1."));
  assert.ok(!opened.json.sessionToken.includes("?"));
  assert.equal(opened.headers.location, undefined);
  const payload = verifyViewerSessionToken(opened.json.sessionToken, SECRET, T0);
  assert.equal(payload.sub, id);
  assert.equal(payload.scope, "remote-view");
});

test("viewer session endpoint accepts only a remote-view bearer token for the request", async (t) => {
  const { id, server, path, origin } = await serverFixture(t);
  const opened = await exchangeCall(server, path, origin, "open");
  const sessionPath = `${path}/session`;
  assert.equal(
    (await call(server.url, `${sessionPath}?token=${opened.json.sessionToken}`)).status,
    401,
  );
  const session = await call(server.url, sessionPath, {
    headers: { authorization: `Bearer ${opened.json.sessionToken}` },
  });
  assert.equal(session.status, 200);
  assert.equal(session.json.viewer, id);
  assert.equal(session.json.preview.status, "opened");
  const coreScoped = signRemoteSessionToken({
    secret: SECRET,
    subject: id,
    scope: "core",
    now: T0,
  }).token;
  assert.equal(
    (await call(server.url, sessionPath, { headers: { authorization: `Bearer ${coreScoped}` } }))
      .status,
    401,
  );
  assert.equal(
    (await call(server.url, sessionPath, { headers: { authorization: `Bearer ${SECRET}` } }))
      .status,
    401,
  );
  const viewerReq = mockReq({
    headers: { authorization: `Bearer ${opened.json.sessionToken}` },
  });
  assert.equal(viewerPrincipalFromRequest(viewerReq, SECRET, T0)?.requestId, id);
  assert.equal(
    viewerPrincipalFromRequest(viewerReq, SECRET, new Date(T0.getTime() + 700_000)),
    undefined,
  );
  const crossSite = await call(server.url, sessionPath, {
    headers: {
      authorization: `Bearer ${opened.json.sessionToken}`,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
    },
  });
  assert.equal(crossSite.status, 403);
});

test("dismiss never mints a viewer token and closing removes the connection file", async (t) => {
  const { dir, dismissId, server, origin } = await serverFixture(t);
  const dismissPath = `/remote-view/requests/${dismissId}`;
  const dismissed = await exchangeCall(server, dismissPath, origin, "dismiss");
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.json.action, "dismiss");
  assert.equal(dismissed.json.sessionToken, undefined, "dismiss never mints a viewer token");
  const reopened = await exchangeCall(server, dismissPath, origin, "open");
  assert.equal(reopened.status, 400);
  await server.close();
  await assert.rejects(readFile(join(dir, REMOTE_VIEW_CONNECTION_FILE), "utf8"), /ENOENT/);
});

test("remote-view server behind a trusted proxy enforces public Host and Origin", async (t) => {
  const dir = await tempDir(t);
  const id = createRemoteViewRequestId();
  await new RemoteViewStore(dir, () => T0.getTime()).create(ENTRY, id, T0, 60);
  const env = {
    GRAFT_REMOTE_SESSION_SECRET: SECRET,
    GRAFT_REMOTE_VIEW_BASE_URL: "https://graft.example.test",
    GRAFT_PUBLIC_URL: "https://graft.example.test",
    GRAFT_TRUSTED_PROXIES: "127.0.0.1",
  };
  const server = await startRemoteViewServer({ directory: dir, env, now: () => T0, port: 0 });
  t.after(() => server.close());
  const path = `/remote-view/requests/${id}`;
  const local = `http://127.0.0.1:${server.port}`;
  const proxyHeaders = {
    host: "graft.example.test",
    "x-forwarded-host": "graft.example.test",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "203.0.113.9",
  };
  assert.equal((await call(local, path, { headers: proxyHeaders })).status, 200);
  assert.equal(
    (await call(local, path, { headers: { ...proxyHeaders, host: "127.0.0.1" } })).status,
    200,
  );
  const wrongHost = await call(local, path, {
    headers: {
      ...proxyHeaders,
      host: "evil.example.test",
      "x-forwarded-host": "evil.example.test",
    },
  });
  assert.equal(wrongHost.status, 421);
  assert.equal(
    (
      await call(local, `${path}/exchange`, {
        method: "POST",
        headers: {
          ...proxyHeaders,
          origin: "https://graft.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "open" }),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call(local, `${path}/exchange`, {
        method: "POST",
        headers: {
          ...proxyHeaders,
          origin: "http://graft.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "open" }),
      })
    ).status,
    403,
  );
});
