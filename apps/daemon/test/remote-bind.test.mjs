// Remote Core listener opt-in: bind validation (no all-interfaces escape), tailnet detection,
// constant-time token compare, Host/Origin checks, separate device/session credentials, read-only
// scope enforcement, credential revocation, and token file permissions. The default Core
// transport stays loopback-only with no remote listener or discovery file.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { openChatStore } from "@graft/store";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { startCoreTransport } from "../dist/core-transport.js";
import {
  REMOTE_TOKEN_FILE,
  findTailnetAddress,
  hostAllowed,
  isTailnetAddress,
  parseRemoteFlags,
  resolveRemoteListenConfig,
  tokensEqual,
  validateBindHost,
} from "../dist/remote-bind.js";

function until(check, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("tailnet detection accepts only Tailscale 100.64.0.0/10 addresses", () => {
  assert.equal(isTailnetAddress("100.64.0.0"), true);
  assert.equal(isTailnetAddress("100.100.12.34"), true);
  assert.equal(isTailnetAddress("100.127.255.255"), true);
  for (const bad of [
    "100.63.255.255",
    "100.128.0.0",
    "192.168.1.20",
    "10.0.0.5",
    "172.16.0.1",
    "127.0.0.1",
    "0.0.0.0",
    "100.64.0.01",
    "100.64.0",
    "100.64.0.1:4781",
    "100.64.0.256",
    "example.com",
  ])
    assert.equal(isTailnetAddress(bad), false, bad);
});

test("bind validation allows loopback/tailnet and refuses every unsafe address", () => {
  assert.deepEqual(validateBindHost("127.0.0.1"), { host: "127.0.0.1" });
  assert.deepEqual(validateBindHost("::1"), { host: "::1" });
  assert.deepEqual(validateBindHost("100.101.2.3"), { host: "100.101.2.3" });

  for (const host of ["0.0.0.0", "::"]) {
    assert.throws(() => validateBindHost(host), /every network interface/);
    assert.throws(() => validateBindHost(host), /Tailscale Serve/);
  }
  for (const host of ["192.168.1.5", "10.0.0.2", "example.com", "100.200.1.1", "::ffff:127.0.0.1"])
    assert.throws(() => validateBindHost(host), /Tailscale 100\.64\.0\.0\/10/);
  assert.throws(() => validateBindHost(""), /no bind address/);
});

test("Host header check trusts only the local proxy path and the bound address", () => {
  // Loopback peer = trusted local proxy path (Tailscale Serve forwarding to 127.0.0.1).
  assert.equal(hostAllowed("box.tailnet.ts.net", "127.0.0.1", 4781, "127.0.0.1"), true);
  assert.equal(hostAllowed("box.tailnet.ts.net", "127.0.0.1", 4781, "::1"), true);
  assert.equal(
    hostAllowed("box.tailnet.ts.net", "127.0.0.1", 4781, "127.0.0.1", { strict: true }),
    false,
  );
  // Direct peer must name the exact bound address (and port, when given).
  assert.equal(hostAllowed("100.99.1.2:4781", "100.99.1.2", 4781, "100.50.0.9"), true);
  assert.equal(hostAllowed("100.99.1.2", "100.99.1.2", 4781, "100.50.0.9"), true);
  assert.equal(hostAllowed("100.99.1.2:9999", "100.99.1.2", 4781, "100.50.0.9"), false);
  assert.equal(hostAllowed("evil.example:4781", "100.99.1.2", 4781, "100.50.0.9"), false);
  assert.equal(hostAllowed("100.99.1.3:4781", "100.99.1.2", 4781, "100.50.0.9"), false);
  assert.equal(hostAllowed(undefined, "100.99.1.2", 4781, "100.50.0.9"), false);
  assert.equal(hostAllowed("", "100.99.1.2", 4781, "100.50.0.9"), false);
  assert.equal(
    hostAllowed("[fd7a:115c:a1e0::1]:4781", "fd7a:115c:a1e0::1", 4781, "100.50.0.9"),
    true,
  );
  assert.equal(hostAllowed("not-a-port", "100.99.1.2", 4781, "100.50.0.9"), false);
});

test("tailnet discovery prefers the tailscale interface and ignores non-tailnet addresses", () => {
  const interfaces = {
    eth0: [{ address: "192.168.1.9", family: "IPv4", internal: false }],
    tailscale0: [{ address: "100.88.7.6", family: "IPv4", internal: false }],
  };
  assert.equal(findTailnetAddress(interfaces), "100.88.7.6");
  assert.equal(
    findTailnetAddress({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [{ address: "10.1.2.3", family: "IPv4", internal: false }],
    }),
    undefined,
  );
});

test("remote flags parse only explicit opt-in listen options and refuse the removed escape", () => {
  assert.deepEqual(parseRemoteFlags(["--core"]), { listenTailnet: false });
  assert.deepEqual(
    parseRemoteFlags([
      "--core",
      "--listen-tailnet",
      "--remote-port=4799",
      "--remote-token",
      "abc123",
      "--remote-read-token",
      "read456",
    ]),
    {
      listenTailnet: true,
      remotePort: 4799,
      remoteToken: "abc123",
      remoteReadToken: "read456",
    },
  );
  assert.deepEqual(parseRemoteFlags(["--core", "--listen-host", "100.64.0.2"]), {
    listenTailnet: false,
    listenHost: "100.64.0.2",
  });
  assert.throws(
    () => parseRemoteFlags(["--core", "--listen-host", "0.0.0.0", "--allow-insecure-bind"]),
    /--allow-insecure-bind was removed/,
  );
  assert.throws(
    () => parseRemoteFlags(["--core", "--listen-tailnet", "--remote-port", "x"]),
    /Invalid --remote-port/,
  );
  assert.throws(
    () => parseRemoteFlags(["--core", "--listen-tailnet", "--remote-port", "70000"]),
    /Invalid --remote-port/,
  );
  assert.throws(() => parseRemoteFlags(["--core", "--listen-host"]), /--listen-host needs/);
  assert.throws(() => parseRemoteFlags(["--core", "--remote-token"]), /--remote-token needs/);
  assert.throws(
    () => parseRemoteFlags(["--core", "--remote-read-token"]),
    /--remote-read-token needs/,
  );
  assert.throws(() => parseRemoteFlags(["--core", "--bogus"]), /Unknown daemon option/);
});

test("remote config requires explicit listen flags and keeps the auto-generated token 0600", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "graft-remote-config-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const interfaces = {
    eth0: [{ address: "192.168.1.4", family: "IPv4", internal: false }],
  };

  assert.equal(
    await resolveRemoteListenConfig({ listenTailnet: false }, { dataDir, env: {} }),
    undefined,
  );
  await assert.rejects(
    () =>
      resolveRemoteListenConfig({ listenTailnet: false, remoteToken: "abc" }, { dataDir, env: {} }),
    /--remote-token needs --listen-tailnet/,
  );
  await assert.rejects(
    () =>
      resolveRemoteListenConfig(
        { listenTailnet: false, remoteReadToken: "abc" },
        { dataDir, env: {} },
      ),
    /--remote-read-token needs --listen-tailnet/,
  );
  await assert.rejects(
    () =>
      resolveRemoteListenConfig({ listenTailnet: false, remotePort: 4781 }, { dataDir, env: {} }),
    /--remote-port needs --listen-tailnet/,
  );
  await assert.rejects(
    () =>
      resolveRemoteListenConfig(
        { listenTailnet: false, listenHost: "0.0.0.0" },
        { dataDir, env: {} },
      ),
    /every network interface/,
  );
  await assert.rejects(
    () =>
      resolveRemoteListenConfig(
        { listenTailnet: true, listenHost: "100.64.0.2" },
        { dataDir, env: {}, interfaces },
      ),
    /either --listen-tailnet or --listen-host/,
  );
  await assert.rejects(
    () => resolveRemoteListenConfig({ listenTailnet: true }, { dataDir, env: {}, interfaces }),
    /found no Tailscale address/,
  );
});

test("remote config generates and reuses a 0600 device token and resolves read tokens", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "graft-remote-token-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const tailnetInterfaces = {
    tailscale0: [{ address: "100.99.1.2", family: "IPv4", internal: false }],
  };
  const generated = await resolveRemoteListenConfig(
    { listenTailnet: true },
    { dataDir, env: {}, interfaces: tailnetInterfaces },
  );
  assert.equal(generated.host, "100.99.1.2");
  assert.equal(generated.port, 4781);
  assert.equal(generated.tokenSource, "generated");
  assert.equal(generated.readToken, undefined);
  assert.equal("insecure" in generated, false);
  assert.match(generated.token, /^[A-Za-z0-9_-]{43}$/);
  const tokenPath = join(dataDir, REMOTE_TOKEN_FILE);
  assert.equal(generated.tokenFile, tokenPath);
  assert.equal((await readFile(tokenPath, "utf8")).trim(), generated.token);
  if (process.platform !== "win32") assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);

  const reused = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "100.99.1.2" },
    { dataDir, env: {}, interfaces: tailnetInterfaces },
  );
  assert.equal(reused.tokenSource, "file");
  assert.equal(reused.token, generated.token);

  const fromEnv = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "100.99.1.2" },
    { dataDir, env: { GRAFT_REMOTE_TOKEN: "env-token-value" }, interfaces: tailnetInterfaces },
  );
  assert.equal(fromEnv.tokenSource, "env");
  assert.equal(fromEnv.token, "env-token-value");

  const fromFlag = await resolveRemoteListenConfig(
    {
      listenTailnet: false,
      listenHost: "100.99.1.2",
      remoteToken: "flag-token",
      remoteReadToken: "read-token",
    },
    { dataDir, env: { GRAFT_REMOTE_TOKEN: "env-token-value" }, interfaces: tailnetInterfaces },
  );
  assert.equal(fromFlag.tokenSource, "flag");
  assert.equal(fromFlag.token, "flag-token");
  assert.equal(fromFlag.readToken, "read-token");

  const readFromEnv = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "100.99.1.2", remoteToken: "flag-token" },
    {
      dataDir,
      env: { GRAFT_REMOTE_READ_TOKEN: "env-read-token" },
      interfaces: tailnetInterfaces,
    },
  );
  assert.equal(readFromEnv.readToken, "env-read-token");

  await assert.rejects(
    () =>
      resolveRemoteListenConfig(
        {
          listenTailnet: false,
          listenHost: "100.99.1.2",
          remoteToken: "same",
          remoteReadToken: "same",
        },
        { dataDir, env: {}, interfaces: tailnetInterfaces },
      ),
    /must be different/,
  );
});

test("tokens compare in constant time with no length or prefix shortcut", () => {
  assert.equal(tokensEqual("secret-token", "secret-token"), true);
  assert.equal(tokensEqual("secret-token", "secret-tokeN"), false);
  assert.equal(tokensEqual("secret-token", "secret"), false);
  assert.equal(tokensEqual("secret-token", "secret-token-extra"), false);
  assert.equal(tokensEqual("secret-token", ""), false);
  assert.equal(tokensEqual("", ""), true);
});

async function startTestTransport(directory, remote) {
  const previousHome = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = join(directory, "browserkit");
  const store = openChatStore(directory);
  const browser = new BrowserControlService();
  let transport;
  try {
    transport = await startCoreTransport(
      directory,
      { browserControl: browser, store },
      undefined,
      remote ? { remote } : {},
    );
  } catch (error) {
    store.close();
    throw error;
  }
  let closed = false;
  return {
    transport,
    close: async () => {
      if (closed) return;
      closed = true;
      await transport.close().catch(() => undefined);
      store.close();
      if (previousHome === undefined) delete process.env.BROWSERKIT_HOME;
      else process.env.BROWSERKIT_HOME = previousHome;
    },
  };
}

function httpStatus(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET", headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function connectResult(url, headers) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers });
    socket.once("open", () => resolve({ opened: true, socket }));
    socket.once("unexpected-response", (_req, response) => {
      resolve({ opened: false, status: response.statusCode });
      socket.terminate();
    });
    socket.once("error", () => resolve({ opened: false, error: true }));
  });
}

/** Opens an upgraded remote socket and returns the one-time invite token the daemon sends. */
async function openInvited(url, headers) {
  const socket = new WebSocket(url, { headers });
  const messages = [];
  socket.on("message", (raw) => messages.push(JSON.parse(String(raw))));
  await once(socket, "open");
  await until(() => messages.some((message) => message.kind === "core.invite"));
  const invite = messages.find((message) => message.kind === "core.invite");
  return { socket, messages, invite: invite.token };
}

function hello(socket, token) {
  socket.send(
    JSON.stringify({
      kind: "core.hello",
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      clientId: randomUUID(),
      surface: "cli",
      token,
    }),
  );
}

function request(socket, body) {
  socket.send(JSON.stringify({ requestId: randomUUID(), ...body }));
}

test("the default Core transport stays loopback-only with no remote listener", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-default-"));
  const running = await startTestTransport(directory);
  t.after(async () => {
    await running.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(running.transport.remote, undefined);
  await assert.rejects(stat(join(directory, "remote-connection.json")), { code: "ENOENT" });
  const local = JSON.parse(await readFile(join(directory, "core-connection.json"), "utf8"));
  assert.match(local.endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/core\/v1$/);
});

test("the remote listener fails closed with 401 and refuses arbitrary Origin and Host", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-remote-"));
  const token = "remote-secret-token-value";
  const running = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
  });
  t.after(async () => {
    await running.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.ok(running.transport.remote);
  const endpoint = running.transport.remote.endpoint;
  assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/core\/v1$/);
  const httpBase = endpoint.replace(/^ws:/, "http:");

  const remoteFile = join(directory, "remote-connection.json");
  const discovery = JSON.parse(await readFile(remoteFile, "utf8"));
  assert.equal(discovery.endpoint, endpoint);
  assert.equal("token" in discovery, false, "remote-connection.json must never carry the token");
  if (process.platform !== "win32") assert.equal((await stat(remoteFile)).mode & 0o777, 0o600);

  assert.equal((await httpStatus(httpBase)).status, 401);
  assert.equal((await httpStatus(httpBase, { authorization: "Bearer wrong" })).status, 401);
  assert.equal(
    (await httpStatus(httpBase, { authorization: `Bearer ${token.slice(0, -1)}` })).status,
    401,
  );
  assert.equal(
    (
      await httpStatus(httpBase, {
        authorization: `Bearer ${token}`,
        origin: "https://evil.example",
      })
    ).status,
    403,
  );
  // Only /core/v1 exists on the remote listener; viewer and other paths are never mounted there.
  assert.equal((await httpStatus(httpBase, { authorization: `Bearer ${token}` })).status, 404);
  assert.equal(
    (
      await httpStatus(`${httpBase.replace(/\/core\/v1$/, "")}/live`, {
        authorization: `Bearer ${token}`,
      })
    ).status,
    404,
  );

  const missing = await connectResult(endpoint);
  assert.equal(missing.opened, false);
  assert.equal(missing.status, 401);
  const wrong = await connectResult(endpoint, { authorization: "Bearer wrong-token" });
  assert.equal(wrong.opened, false);
  assert.equal(wrong.status, 401);
  const crossSite = await connectResult(endpoint, {
    authorization: `Bearer ${token}`,
    origin: "https://evil.example",
  });
  assert.equal(crossSite.opened, false);
  assert.equal(crossSite.status, 403);

  // A loopback peer is the trusted local proxy path (Tailscale Serve may present the hostname).
  const proxied = await connectResult(endpoint, {
    authorization: `Bearer ${token}`,
    host: "box.tailnet.ts.net",
  });
  assert.equal(proxied.opened, true);
  proxied.socket.terminate();

  await running.transport.close();
  await assert.rejects(stat(remoteFile), { code: "ENOENT" });
});

test("strict Host mode rejects an arbitrary Host header even from a loopback peer", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-host-"));
  const token = "strict-host-token";
  const running = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
    strictHost: true,
  });
  t.after(async () => {
    await running.close();
    await rm(directory, { recursive: true, force: true });
  });
  const endpoint = running.transport.remote.endpoint;
  const port = running.transport.remote.port;
  const httpBase = endpoint.replace(/^ws:/, "http:");
  const badHost = await connectResult(endpoint, {
    authorization: `Bearer ${token}`,
    host: "evil.example:1234",
  });
  assert.equal(badHost.opened, false);
  assert.equal(badHost.status, 403);
  const badHttp = await httpStatus(httpBase, {
    authorization: `Bearer ${token}`,
    host: "evil.example",
  });
  assert.equal(badHttp.status, 403);
  assert.match(badHttp.body, /HOST_NOT_ALLOWED/);
  const goodHost = await connectResult(endpoint, {
    authorization: `Bearer ${token}`,
    host: `127.0.0.1:${port}`,
  });
  assert.equal(goodHost.opened, true);
  goodHost.socket.terminate();
});

test("device bearer and session invite are separate credentials and never reused", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-invite-"));
  const token = "remote-device-bearer-token";
  const running = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
  });
  t.after(async () => {
    await running.close();
    await rm(directory, { recursive: true, force: true });
  });
  const endpoint = running.transport.remote.endpoint;

  // Reusing the device bearer as the hello token is refused.
  const reused = await openInvited(endpoint, { authorization: `Bearer ${token}` });
  assert.match(reused.invite, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(reused.invite, token);
  hello(reused.socket, token);
  const [reuseCode, reuseReason] = await once(reused.socket, "close");
  assert.equal(reuseCode, 1008);
  assert.equal(String(reuseReason), "AUTHENTICATION_FAILED");

  // The one-time invite completes the handshake, and every new connection gets a fresh invite.
  const first = await openInvited(endpoint, { authorization: `Bearer ${token}` });
  hello(first.socket, first.invite);
  await until(() => first.messages.some((message) => message.kind === "core.ready"));
  first.socket.terminate();
  const second = await openInvited(endpoint, { authorization: `Bearer ${token}` });
  assert.notEqual(second.invite, first.invite);
  hello(second.socket, first.invite);
  const [staleCode, staleReason] = await once(second.socket, "close");
  assert.equal(staleCode, 1008);
  assert.equal(String(staleReason), "AUTHENTICATION_FAILED");
  const third = await openInvited(endpoint, { authorization: `Bearer ${token}` });
  hello(third.socket, third.invite);
  await until(() => third.messages.some((message) => message.kind === "core.ready"));
  third.socket.terminate();
});

test("a read-only device token is denied browser and tool actions server-side", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-scope-"));
  const token = "full-device-token";
  const readToken = "read-only-device-token";
  const running = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
    readToken,
  });
  t.after(async () => {
    await running.close();
    await rm(directory, { recursive: true, force: true });
  });
  const endpoint = running.transport.remote.endpoint;

  const read = await openInvited(endpoint, { authorization: `Bearer ${readToken}` });
  hello(read.socket, read.invite);
  await until(() => read.messages.some((message) => message.kind === "core.ready"));

  request(read.socket, { kind: "core.health" });
  await until(() => read.messages.some((message) => message.kind === "core.health.result"));
  request(read.socket, { kind: "core.browsers" });
  await until(() => read.messages.some((message) => message.kind === "core.browsers.result"));
  request(read.socket, { kind: "core.tool.list" });
  await until(() =>
    read.messages.some(
      (message) => message.kind === "core.tool.result" && Array.isArray(message.tools),
    ),
  );

  request(read.socket, {
    kind: "core.browser.run",
    code: "return 1",
    session: "sdk",
  });
  await until(() => read.messages.some((message) => message.kind === "core.browser.result"));
  const denied = read.messages.find((message) => message.kind === "core.browser.result");
  assert.match(String(denied.error), /SCOPE_DENIED/);

  request(read.socket, {
    kind: "core.tool.call",
    tool: "browser_code",
    session: "mcp",
    arguments: { code: "return 1" },
  });
  await until(() =>
    read.messages.some(
      (message) => message.kind === "core.tool.result" && message.isError === true,
    ),
  );
  const toolDenied = read.messages.find(
    (message) => message.kind === "core.tool.result" && message.isError === true,
  );
  assert.match(String(toolDenied.error), /SCOPE_DENIED/);

  request(read.socket, { kind: "core.settings" });
  await until(() => read.messages.some((message) => message.kind === "core.settings.result"));
  assert.match(
    String(read.messages.find((message) => message.kind === "core.settings.result").error),
    /SCOPE_DENIED/,
  );
  read.socket.terminate();
});

test("replacing the device credential revokes the old bearer token", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-revoke-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const oldToken = "old-device-token";
  const first = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token: oldToken,
    tokenSource: "flag",
  });
  const endpoint = first.transport.remote.endpoint;
  const ok = await openInvited(endpoint, { authorization: `Bearer ${oldToken}` });
  hello(ok.socket, ok.invite);
  await until(() => ok.messages.some((message) => message.kind === "core.ready"));
  ok.socket.terminate();
  await first.close();

  // The operator rotates the token file: the old bearer no longer authenticates.
  const tokenPath = join(directory, REMOTE_TOKEN_FILE);
  await writeFile(tokenPath, "rotated-device-token\n", { mode: 0o600 });
  const config = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "127.0.0.1", remotePort: 0 },
    { dataDir: directory, env: {} },
  );
  assert.equal(config.tokenSource, "file");
  assert.equal(config.token, "rotated-device-token");
  const second = await startTestTransport(directory, config);
  t.after(() => second.close());
  const newEndpoint = second.transport.remote.endpoint;
  const revoked = await connectResult(newEndpoint, { authorization: `Bearer ${oldToken}` });
  assert.equal(revoked.opened, false);
  assert.equal(revoked.status, 401);
  const rotated = await openInvited(newEndpoint, {
    authorization: "Bearer rotated-device-token",
  });
  hello(rotated.socket, rotated.invite);
  await until(() => rotated.messages.some((message) => message.kind === "core.ready"));
  rotated.socket.terminate();
});

test("chmod 0644 on the remote token file is repaired to 0600 when reused", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permissions only");
  const dataDir = await mkdtemp(join(tmpdir(), "graft-remote-perm-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const tokenPath = join(dataDir, REMOTE_TOKEN_FILE);
  await writeFile(tokenPath, "existing-token\n", { mode: 0o600 });
  await chmod(tokenPath, 0o644);
  const config = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "127.0.0.1" },
    { dataDir, env: {} },
  );
  assert.equal(config.tokenSource, "file");
  assert.equal(config.token, "existing-token");
  assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
});

test("parseRemoteEnv enables opt-in tailnet listening for managed daemons and stays loopback-only by default", async (t) => {
  const { parseRemoteEnv } = await import("../dist/remote-bind.js");
  const dataDir = await mkdtemp(join(tmpdir(), "graft-remote-env-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const tailnetInterfaces = {
    tailscale0: [{ address: "100.99.1.9", family: "IPv4", internal: false }],
  };
  assert.equal(
    await resolveRemoteListenConfig(parseRemoteEnv({}), {
      dataDir,
      env: {},
      interfaces: tailnetInterfaces,
    }),
    undefined,
  );
  const cfg = await resolveRemoteListenConfig(
    parseRemoteEnv({ GRAFT_LISTEN_TAILNET: "1", GRAFT_REMOTE_PORT: "4799" }),
    { dataDir, env: {}, interfaces: tailnetInterfaces },
  );
  assert.equal(cfg.host, "100.99.1.9");
  assert.equal(cfg.port, 4799);
  assert.throws(() => parseRemoteEnv({ GRAFT_REMOTE_PORT: "bad" }), /Invalid --remote-port/);
});

test("F7/J32: core.remote.revoke stops remote connections, denies the old credential on reconnect and stays revoked across restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-core-revoke-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = "remote-secret-token-value";
  const readToken = "read-secret-token-value";
  const running = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
    readToken,
  });
  const endpoint = running.transport.remote.endpoint;
  const auth = { authorization: `Bearer ${token}` };
  const readAuth = { authorization: `Bearer ${readToken}` };

  // A read-only device credential cannot revoke; the full credential can.
  const readonly = await openInvited(endpoint, readAuth);
  hello(readonly.socket, readonly.invite);
  await until(() => readonly.messages.some((m) => m.kind === "core.ready"));
  request(readonly.socket, { kind: "core.remote.revoke" });
  await until(() =>
    readonly.messages.some(
      (m) => m.kind === "core.remote.revoke.result" && /SCOPE_DENIED/.test(m.error ?? ""),
    ),
  );
  readonly.socket.terminate();

  const other = await openInvited(endpoint, auth);
  hello(other.socket, other.invite);
  await until(() => other.messages.some((m) => m.kind === "core.ready"));
  const otherClosed = once(other.socket, "close");

  const requester = await openInvited(endpoint, auth);
  hello(requester.socket, requester.invite);
  await until(() => requester.messages.some((m) => m.kind === "core.ready"));
  request(requester.socket, { kind: "core.remote.revoke" });
  const ack = await (async () => {
    for (let i = 0; i < 200; i += 1) {
      const found = requester.messages.find((m) => m.kind === "core.remote.revoke.result");
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("no core.remote.revoke.result");
  })();
  assert.equal(ack.ok, true);
  assert.equal(ack.revoked, true);
  assert.ok(ack.connectionsClosed >= 1, "the other remote connection was terminated");
  await otherClosed;
  assert.equal(
    (await connectResult(endpoint, auth)).status,
    401,
    "the revoked credential is denied on reconnect",
  );
  assert.equal(
    (await connectResult(endpoint, readAuth)).status,
    401,
    "the read token is revoked too",
  );
  await running.close();

  // A daemon restart keeps refusing the revoked credential; a new token re-pairs cleanly.
  const restarted = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token,
    tokenSource: "flag",
  });
  assert.equal(
    (await connectResult(restarted.transport.remote.endpoint, auth)).status,
    401,
    "revocation survives a restart",
  );
  await restarted.close();
  const repartnered = await startTestTransport(directory, {
    host: "127.0.0.1",
    port: 0,
    token: "fresh-remote-token-value",
    tokenSource: "flag",
  });
  t.after(() => repartnered.close());
  const fresh = await openInvited(repartnered.transport.remote.endpoint, {
    authorization: "Bearer fresh-remote-token-value",
  });
  assert.ok(fresh.invite, "a new device token pairs after revocation");
  fresh.socket.terminate();
});
