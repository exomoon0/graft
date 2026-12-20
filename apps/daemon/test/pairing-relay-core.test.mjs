// Paired host Core bridge over the relay path: the host's PairingService must authenticate to its
// real local Core with the host's own token when a paired client opens the encrypted Core stream.
// Uses a loopback relay fixture (no cloudflared/external network) and the real Core listener.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { openChatStore } from "@graft/store";
import { PairingService } from "../dist/pairing-service.js";
import { PairLinkManager } from "../dist/pairing-client.js";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { startCoreTransport } from "../dist/core-transport.js";
import { NOW, tempDir } from "./site-carryover-helpers.mjs";

async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startRealHostCore(t, directory) {
  const previousHome = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = join(directory, "browserkit");
  const store = openChatStore(directory);
  const browser = new BrowserControlService();
  let transport;
  try {
    transport = await startCoreTransport(directory, { browserControl: browser, store });
  } catch (error) {
    store.close();
    if (previousHome === undefined) delete process.env.BROWSERKIT_HOME;
    else process.env.BROWSERKIT_HOME = previousHome;
    throw error;
  }
  let closed = false;
  t.after(async () => {
    if (closed) return;
    closed = true;
    await transport.close().catch(() => undefined);
    store.close();
    if (previousHome === undefined) delete process.env.BROWSERKIT_HOME;
    else process.env.BROWSERKIT_HOME = previousHome;
  });
  return transport;
}

function fakeClientBrowser() {
  return {
    connectedBrowsers: () => [],
    remoteViewLink: () => ({ remoteViewTabs: () => [] }),
  };
}

async function relayPairFixture(t, hostDir) {
  const clientDir = await tempDir(t, "graft-pair-relay-client-");
  const service = new PairingService({
    browser: {},
    directory: hostDir,
    hostName: "host-box",
    now: () => NOW,
    tunnel: async (localUrl) => ({ publicUrl: localUrl, stop: () => undefined }),
  });
  await service.start();
  t.after(() => service.stop());
  const created = await service.createTicket({ direct: [], relay: true });
  const client = new PairLinkManager({
    browser: fakeClientBrowser(),
    directory: clientDir,
    hostName: "laptop",
    now: () => NOW,
    presenceIntervalMs: 80,
    reconnectDelayMs: 80,
  });
  await client.start();
  t.after(() => client.stop());
  const joined = await client.join(created.ticket);
  return { hostDir, clientDir, service, client, created, joined };
}

async function pairProxyPort(clientDir) {
  const parsed = JSON.parse(await readFile(join(clientDir, "pair-proxy.json"), "utf8"));
  return parsed.pairings[0].port;
}

function openPairProxyCore(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/core/v1`);
  const received = [];
  socket.on("message", (raw) => received.push(JSON.parse(String(raw))));
  const closed = new Promise((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: String(reason) }));
  });
  const open = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { socket, received, closed, open };
}

function sendCliHello(socket) {
  socket.send(
    JSON.stringify({
      kind: "core.hello",
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      clientId: randomUUID(),
      surface: "cli",
      clientPid: process.pid,
      // The local CLI's own token is accepted by its local proxy, then replaced by the host's
      // own Core token on the paired link; the host token is never exposed to this client.
      token: "local-pair-proxy-token",
    }),
  );
}

test("paired remote Core proxy authenticates to the host's real Core over relay", async (t) => {
  const hostDir = await tempDir(t, "graft-pair-relay-core-host-");
  await startRealHostCore(t, hostDir);
  // No coreConnection override: the pairing service must read the host's real
  // core-connection.json, exactly as the daemon does in production.
  const f = await relayPairFixture(t, hostDir);
  assert.equal(f.joined.mode, "relay");

  const proxy = openPairProxyCore(await pairProxyPort(f.clientDir));
  await proxy.open;
  sendCliHello(proxy.socket);
  await until(() => proxy.received.some((m) => m.kind === "core.ready"), "core.ready over relay");

  // The doctor probe sequence: core.health then a round-trip core.ping.
  const healthId = randomUUID();
  proxy.socket.send(JSON.stringify({ kind: "core.health", requestId: healthId }));
  const health = await until(
    () => proxy.received.find((m) => m.kind === "core.health.result" && m.requestId === healthId),
    "core.health.result over relay",
  );
  assert.equal(health.daemon, true);
  // No browser extension is connected in this headless fixture; daemon:true proves the real
  // Core accepted the host bridge's hello and routed the doctor's health probe.
  assert.equal(health.extension, false);
  assert.equal(health.engine, false);

  const pingId = randomUUID();
  proxy.socket.send(JSON.stringify({ kind: "core.ping", requestId: pingId }));
  const ping = await until(
    () => proxy.received.find((m) => m.kind === "core.ping.result" && m.requestId === pingId),
    "core.ping.result over relay",
  );
  assert.equal(ping.ok, true);
  proxy.socket.terminate();
});

test("paired Core proxy fails closed when the host's local Core token is stale", async (t) => {
  const hostDir = await tempDir(t, "graft-pair-relay-stale-host-");
  await startRealHostCore(t, hostDir);
  // Corrupt only the host's discovery token: the real Core keeps its original in-memory token.
  const connectionPath = join(hostDir, "core-connection.json");
  const discovery = JSON.parse(await readFile(connectionPath, "utf8"));
  await writeFile(connectionPath, JSON.stringify({ ...discovery, token: "stale-token" }), {
    mode: 0o600,
  });
  const f = await relayPairFixture(t, hostDir);

  const proxy = openPairProxyCore(await pairProxyPort(f.clientDir));
  await proxy.open;
  sendCliHello(proxy.socket);
  let timer;
  const ended = await Promise.race([
    proxy.closed,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ code: 0, reason: "timed out" }), 4000);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  assert.equal(ended.code, 1011);
  assert.match(ended.reason, /local Core closed \(1008 AUTHENTICATION_FAILED\)/);
  assert.equal(
    proxy.received.some((m) => m.kind === "core.ready"),
    false,
  );
});

test("revoked paired device fails closed before reaching the host Core", async (t) => {
  const hostDir = await tempDir(t, "graft-pair-relay-revoke-host-");
  await startRealHostCore(t, hostDir);
  const f = await relayPairFixture(t, hostDir);
  assert.equal(await f.service.revokeDevice(f.joined.pairingId), true);
  await until(
    () => !f.client.list().some((link) => link.pairingId === f.joined.pairingId && link.connected),
    "client link torn down after revoke",
  );

  const proxy = openPairProxyCore(await pairProxyPort(f.clientDir));
  await proxy.open;
  sendCliHello(proxy.socket);
  const ended = await proxy.closed;
  assert.equal(ended.code, 1011);
  assert.equal(ended.reason, "PAIR_LINK_OFFLINE");
  assert.equal(
    proxy.received.some((m) => m.kind === "core.ready"),
    false,
  );
});
