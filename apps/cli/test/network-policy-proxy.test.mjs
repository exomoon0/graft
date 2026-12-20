// Loopback integration tests for the transport guard proxy: real HTTP/CONNECT/WebSocket
// traffic through node:http/node:net servers, metadata and DNS-rebind blocks, configurable
// private/loopback flags, upstream HTTP and SOCKS5 chaining, and the detached helper lifecycle.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as httpServer, request } from "node:http";
import { connect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNetworkPolicyProxy } from "../dist/network-policy-proxy.js";
import {
  guardProxyMonitorPath,
  guardProxyReadyPath,
  spawnGuardProxyProcess,
  stopGuardProxyProcess,
} from "../dist/guard-proxy-process.js";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const closeServer = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

function startHttpTarget(handler = (req, res) => res.end(`ok ${req.url}`)) {
  const hits = [];
  const server = httpServer((req, res) => {
    hits.push({ method: req.method, url: req.url, host: req.headers.host });
    handler(req, res);
  });
  return listen(server).then((port) => ({
    port,
    hits,
    close: () => closeServer(server),
  }));
}

async function startEchoTarget() {
  const server = netServer((socket) => {
    socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("E:"), chunk])));
  });
  const port = await listen(server);
  return { port, close: () => closeServer(server) };
}

function proxyHttp(proxyPort, url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: options.method ?? "GET",
        path: url,
        headers: { host: parsed.host, ...(options.headers ?? {}) },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function readUntilDelimiter(socket, delimiter) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const text = buffer.toString("latin1");
      const index = text.indexOf(delimiter);
      if (index === -1) return;
      const end = index + delimiter.length;
      const head = text.slice(0, end);
      const rest = buffer.subarray(end);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      socket.pause();
      if (rest.length) socket.unshift(rest);
      resolve({ head, rest });
    };
    const onError = (error) => reject(error);
    const onClose = () => reject(new Error("socket closed before delimiter"));
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

async function openConnect(proxyPort, target) {
  const socket = connect(proxyPort, "127.0.0.1");
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const { head } = await readUntilDelimiter(socket, "\r\n\r\n");
  const statusLine = head.split("\r\n", 1)[0] ?? "";
  const status = Number(statusLine.split(" ")[1] ?? 0);
  return { socket, status, statusLine };
}

async function connectBlocked(proxyPort, target) {
  const { socket, statusLine } = await openConnect(proxyPort, target);
  socket.destroy();
  return statusLine;
}

async function connectEcho(proxyPort, target, payload) {
  const { socket, status } = await openConnect(proxyPort, target);
  if (status !== 200) {
    const { head } = await readUntilDelimiter(socket, "\r\n\r\n");
    socket.destroy();
    throw new Error(`CONNECT refused: ${head}`);
  }
  socket.resume();
  const answer = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("echo timeout")), 4000);
    socket.write(payload);
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes(`E:${payload}`)) {
        clearTimeout(timer);
        resolve(buffer);
      }
    });
    socket.once("error", reject);
  });
  socket.destroy();
  return answer;
}

async function startUpgradeTarget() {
  const hits = [];
  const server = netServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes("\r\n\r\n")) return;
      const firstLine = buffer.split("\r\n", 1)[0] ?? "";
      if (!hits.length) hits.push(firstLine);
      const rest = buffer.slice(buffer.indexOf("\r\n\r\n") + 4);
      if (!socket.upgraded) {
        socket.upgraded = true;
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
        if (rest) socket.write(`WS:${rest}`);
      } else if (rest) socket.write(`WS:${rest}`);
    });
  });
  const port = await listen(server);
  return { port, hits, close: () => closeServer(server) };
}

async function upgradeViaProxy(proxyPort, url) {
  const parsed = new URL(url);
  const socket = connect(proxyPort, "127.0.0.1");
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    `GET ${url} HTTP/1.1\r\nHost: ${parsed.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
  );
  const { head } = await readUntilDelimiter(socket, "\r\n\r\n");
  const status = Number(head.split(" ")[1] ?? 0);
  if (status !== 101) {
    socket.destroy();
    return { status, head };
  }
  socket.resume();
  const message = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("upgrade echo timeout")), 4000);
    socket.write("chat");
    socket.on("data", (chunk) => {
      if (chunk.toString().includes("WS:chat")) {
        clearTimeout(timer);
        resolve(chunk.toString());
      }
    });
    socket.once("error", reject);
  });
  socket.destroy();
  return { status, message };
}

async function startHttpUpstream() {
  const hits = [];
  const server = httpServer((req, res) => {
    hits.push({ kind: "request", method: req.method, url: req.url, host: req.headers.host });
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end("bad url");
      return;
    }
    const outgoing = request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    outgoing.on("error", () => {
      res.writeHead(502);
      res.end("upstream failed");
    });
    req.pipe(outgoing);
  });
  server.on("connect", (req, clientSocket, head) => {
    hits.push({ kind: "connect", target: req.url });
    const index = req.url.lastIndexOf(":");
    const host = req.url.slice(0, index);
    const port = Number(req.url.slice(index + 1));
    const upstream = connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    clientSocket.on("error", () => upstream.destroy());
  });
  const port = await listen(server);
  return { port, hits, close: () => closeServer(server) };
}

function parseSocks5Address(buffered) {
  if (buffered.length < 4) return undefined;
  const atyp = buffered[3];
  let addressLength;
  let headerLength;
  if (atyp === 0x01) {
    addressLength = 4;
    headerLength = 10;
  } else if (atyp === 0x04) {
    addressLength = 16;
    headerLength = 22;
  } else if (atyp === 0x03) {
    if (buffered.length < 5) return undefined;
    addressLength = buffered[4];
    headerLength = 7 + addressLength;
  } else return undefined;
  if (buffered.length < headerLength) return undefined;
  return { atyp, addressLength, headerLength };
}

function socks5Destination(buffered, atyp, addressLength, headerLength) {
  const offset = atyp === 0x03 ? 5 + addressLength : 4 + addressLength;
  let host;
  if (atyp === 0x01) host = [...buffered.subarray(4, 8)].join(".");
  else if (atyp === 0x04) {
    const groups = [];
    for (let index = 0; index < 8; index++)
      groups.push(buffered.readUInt16BE(4 + index * 2).toString(16));
    host = groups.join(":");
  } else host = buffered.subarray(5, 5 + addressLength).toString();
  return {
    host,
    port: buffered.readUInt16BE(offset),
    rest: buffered.subarray(headerLength),
  };
}

async function startSocks5Upstream() {
  const hits = [];
  const server = netServer((client) => {
    let phase = "greeting";
    let buffered = Buffer.alloc(0);
    let targetSocket;
    const connectTarget = (host, port, rest) => {
      targetSocket = connect(port, host, () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (rest.length) targetSocket.write(rest);
        buffered = Buffer.alloc(0);
        client.removeListener("data", onData);
        phase = "tunnel";
        client.pipe(targetSocket);
        targetSocket.pipe(client);
      });
      targetSocket.on("error", () => client.destroy());
      client.on("error", () => targetSocket?.destroy());
    };
    const onData = (chunk) => {
      if (phase === "tunnel") return;
      buffered = Buffer.concat([buffered, chunk]);
      if (phase === "greeting") {
        if (buffered.length < 2 + buffered[1]) return;
        buffered = buffered.subarray(2 + buffered[1]);
        client.write(Buffer.from([0x05, 0x00]));
        phase = "request";
      }
      const parsed = parseSocks5Address(buffered);
      if (!parsed) return;
      const { host, port, rest } = socks5Destination(
        buffered,
        parsed.atyp,
        parsed.addressLength,
        parsed.headerLength,
      );
      hits.push({ host, port, atyp: parsed.atyp });
      phase = "connecting";
      connectTarget(host, port, rest);
    };
    client.on("data", onData);
  });
  const port = await listen(server);
  return { port, hits, close: () => closeServer(server) };
}

test("guard proxy with defaults forwards HTTP, CONNECT raw TCP and WebSocket upgrades", async () => {
  const target = await startHttpTarget();
  const echo = await startEchoTarget();
  const upgrade = await startUpgradeTarget();
  const guard = await createNetworkPolicyProxy();
  try {
    const httpAnswer = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/hello?x=1`);
    assert.equal(httpAnswer.status, 200);
    assert.equal(httpAnswer.body, "ok /hello?x=1");
    assert.equal(target.hits.length, 1);

    const echoAnswer = await connectEcho(guard.port, `127.0.0.1:${echo.port}`, "ping");
    assert.match(echoAnswer, /E:ping/);

    const wsAnswer = await upgradeViaProxy(guard.port, `ws://127.0.0.1:${upgrade.port}/chat`);
    assert.equal(wsAnswer.status, 101);
    assert.match(wsAnswer.message, /WS:chat/);
    assert.match(upgrade.hits[0], /^GET \/chat HTTP\/1\.1$/);
  } finally {
    await guard.close();
    await target.close();
    await echo.close();
    await upgrade.close();
  }
});

test("allowLoopback false blocks HTTP, CONNECT, upgrades and DNS rebinding before connect", async () => {
  const target = await startHttpTarget();
  const echo = await startEchoTarget();
  const upgrade = await startUpgradeTarget();
  let resolves = 0;
  const guard = await createNetworkPolicyProxy({
    allowLoopback: false,
    resolve: async () => {
      resolves++;
      return [{ address: "127.0.0.1", family: 4 }];
    },
  });
  try {
    const direct = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/blocked`);
    assert.equal(direct.status, 403);
    assert.match(direct.body, /loopback address 127\.0\.0\.1/);
    const localhost = await proxyHttp(guard.port, `http://localhost:${target.port}/blocked`);
    assert.equal(localhost.status, 403);
    assert.match(localhost.body, /loopback host localhost/);
    const rebind = await proxyHttp(guard.port, `http://rebind.example:${target.port}/blocked`);
    assert.equal(rebind.status, 403);
    assert.match(rebind.body, /rebind\.example resolved to loopback address/);
    assert.equal(resolves, 1, "one resolution, rejected before any connect");

    assert.match(await connectBlocked(guard.port, `127.0.0.1:${echo.port}`), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, `rebind.example:${echo.port}`), /403 Forbidden/);
    const ws = await upgradeViaProxy(guard.port, `ws://127.0.0.1:${upgrade.port}/chat`);
    assert.equal(ws.status, 403);
    assert.match(ws.head, /403 Forbidden/);

    assert.equal(target.hits.length, 0, "no request reached the loopback target");
    assert.equal(upgrade.hits.length, 0, "no upgrade reached the loopback target");
  } finally {
    await guard.close();
    await target.close();
    await echo.close();
    await upgrade.close();
  }
});

test("metadata endpoints and DNS rebinding into metadata are always blocked", async () => {
  const resolves = [];
  const resolver = async (host) => {
    resolves.push(host);
    if (host.includes("meta-v4")) return [{ address: "169.254.169.254", family: 4 }];
    if (host.includes("meta-v6")) return [{ address: "fd20:ce::254", family: 6 }];
    if (host.includes("meta-mixed"))
      return [
        { address: "93.184.215.14", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ];
    return [{ address: "93.184.215.14", family: 4 }];
  };
  const guard = await createNetworkPolicyProxy({ resolve: resolver });
  try {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.goog/computeMetadata/v1/",
      "http://meta-v4.example/latest/meta-data/",
      "http://meta-v6.example/latest/meta-data/",
      "http://meta-mixed.example/latest/meta-data/",
    ]) {
      const answer = await proxyHttp(guard.port, url);
      assert.equal(answer.status, 403, url);
      assert.match(answer.body, /Blocked by Graft network policy: .*(metadata|link-local)/, url);
    }
    assert.equal(
      resolves.includes("metadata.google.internal") || resolves.includes("metadata.goog"),
      false,
      "metadata hostnames are refused without DNS",
    );
    assert.match(await connectBlocked(guard.port, "169.254.169.254:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "169.254.170.2:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "metadata.google.internal:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "[fd00:ec2::254]:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "[fd20:ce::254]:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "[fe80::1]:80"), /403 Forbidden/);
    assert.match(await connectBlocked(guard.port, "meta-v4.example:80"), /403 Forbidden/);
  } finally {
    await guard.close();
  }
});

test("allowPrivateNetwork false blocks private targets and names while loopback stays usable", async () => {
  const target = await startHttpTarget();
  let resolves = 0;
  const guard = await createNetworkPolicyProxy({
    allowPrivateNetwork: false,
    resolve: async () => {
      resolves++;
      return [{ address: "10.0.0.5", family: 4 }];
    },
  });
  try {
    const loopback = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/ok`);
    assert.equal(loopback.status, 200);
    const literalPrivate = await proxyHttp(guard.port, "http://10.0.0.5/secret");
    assert.equal(literalPrivate.status, 403);
    assert.match(literalPrivate.body, /private address 10\.0\.0\.5/);
    const internal = await proxyHttp(guard.port, "http://db.internal/secret");
    assert.equal(internal.status, 403);
    assert.match(internal.body, /private host db\.internal/);
    const resolved = await proxyHttp(guard.port, "http://internal.example/secret");
    assert.equal(resolved.status, 403);
    assert.match(resolved.body, /internal\.example resolved to private address/);
    assert.equal(resolves, 1);
    assert.match(await connectBlocked(guard.port, "10.0.0.5:80"), /403 Forbidden/);
  } finally {
    await guard.close();
    await target.close();
  }
});

test("guard chains HTTP and CONNECT through an upstream HTTP proxy and blocks before it", async () => {
  const target = await startHttpTarget((req, res) => res.end(`chained ${req.url}`));
  const echo = await startEchoTarget();
  const upstream = await startHttpUpstream();
  const guard = await createNetworkPolicyProxy({
    upstreamProxy: `http://127.0.0.1:${upstream.port}`,
  });
  try {
    const answer = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/via-upstream`);
    assert.equal(answer.status, 200);
    assert.equal(answer.body, "chained /via-upstream");

    const echoAnswer = await connectEcho(guard.port, `127.0.0.1:${echo.port}`, "through");
    assert.match(echoAnswer, /E:through/);

    assert.equal(
      upstream.hits.some((hit) => hit.kind === "request"),
      true,
    );
    assert.equal(
      upstream.hits.some((hit) => hit.kind === "connect"),
      true,
    );
    const seenRequest = upstream.hits.find((hit) => hit.kind === "request");
    assert.match(seenRequest.url, /^http:\/\/127\.0\.0\.1:\d+\/via-upstream$/);

    const before = upstream.hits.length;
    const blocked = await proxyHttp(guard.port, "http://metadata.google.internal/latest");
    assert.equal(blocked.status, 403);
    const blockedConnect = await connectBlocked(guard.port, "169.254.169.254:80");
    assert.match(blockedConnect, /403 Forbidden/);
    assert.equal(upstream.hits.length, before, "blocked targets never touch the upstream");
  } finally {
    await guard.close();
    await target.close();
    await echo.close();
    await upstream.close();
  }
});

test("guard chains HTTP and CONNECT through an upstream SOCKS5 proxy", async () => {
  const target = await startHttpTarget((req, res) => res.end(`socks ${req.url}`));
  const echo = await startEchoTarget();
  const socks = await startSocks5Upstream();
  const guard = await createNetworkPolicyProxy({
    upstreamProxy: `socks5://127.0.0.1:${socks.port}`,
  });
  try {
    const answer = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/via-socks`);
    assert.equal(answer.status, 200);
    assert.equal(answer.body, "socks /via-socks");
    const echoAnswer = await connectEcho(guard.port, `127.0.0.1:${echo.port}`, "socksping");
    assert.match(echoAnswer, /E:socksping/);
    assert.equal(socks.hits.length, 2);
    assert.ok(socks.hits.every((hit) => hit.atyp === 0x01));
    assert.equal(socks.hits[0].port, target.port);
    assert.equal(socks.hits[1].port, echo.port);
  } finally {
    await guard.close();
    await target.close();
    await echo.close();
    await socks.close();
  }
});

test("guard rejects malformed targets cleanly and keeps serving", async () => {
  const target = await startHttpTarget();
  const guard = await createNetworkPolicyProxy({
    resolve: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  try {
    const noHost = await new Promise((resolve, reject) => {
      const socket = connect(guard.port, "127.0.0.1", () => {
        socket.write("CONNECT nonsense HTTP/1.1\r\nHost: nonsense\r\n\r\n");
      });
      let text = "";
      socket.on("data", (chunk) => (text += chunk.toString()));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    assert.match(noHost, /403 Forbidden/);
    const unresolved = await proxyHttp(guard.port, "http://nowhere.example/x");
    assert.equal(unresolved.status, 403);
    assert.match(unresolved.body, /could not resolve/);
    // The proxy is still healthy after error paths.
    const healthy = await proxyHttp(guard.port, `http://127.0.0.1:${target.port}/alive`);
    assert.equal(healthy.status, 200);
  } finally {
    await guard.close();
    await target.close();
  }
});

test("detached guard proxy helper starts, enforces policy, and stops cleanly", async () => {
  const target = await startHttpTarget();
  const dir = await mkdtemp(join(tmpdir(), "graft-guard-helper-"));
  const handle = await spawnGuardProxyProcess({
    dataDir: dir,
    name: "eval",
    config: { allowPrivateNetwork: true, allowLoopback: true },
  });
  try {
    assert.ok(handle.pid > 0);
    assert.ok(handle.port >= 1 && handle.port <= 65_535);
    await handle.attachChrome?.(process.pid);
    const ready = await proxyHttp(handle.port, `http://127.0.0.1:${target.port}/helper`);
    assert.equal(ready.status, 200);
    const blocked = await proxyHttp(handle.port, "http://169.254.169.254/latest");
    assert.equal(blocked.status, 403);
  } finally {
    await stopGuardProxyProcess(dir, "eval", handle.pid);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(handle.pid, 0);
        await new Promise((done) => setTimeout(done, 25));
      } catch {
        break;
      }
    }
    await assert.rejects(async () => {
      process.kill(handle.pid, 0);
    });
    await rm(guardProxyReadyPath(dir, "eval"), { force: true });
    await rm(guardProxyMonitorPath(dir, "eval"), { force: true });
    await rm(dir, { recursive: true, force: true });
    await target.close();
  }
});
