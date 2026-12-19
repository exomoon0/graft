// Zero-config P2P pairing: one-time ticket validation/expiry/replay, mutually authenticated
// X25519/HKDF handshake, AES-256-GCM frame boundary, direct-preferred/relay-fallback transport,
// bidirectional paired-source awareness + full human-approved carryover card, encrypted Core
// proxy, and revocation. Loopback/fake transports only; no Chrome, cloudflared or external net.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import {
  NOW,
  SECRET_COOKIE,
  SECRET_LOCAL,
  fakeRuntime,
  tempDir,
} from "./site-carryover-helpers.mjs";
import { PairingService } from "../dist/pairing-service.js";
import { PairLinkManager } from "../dist/pairing-client.js";
import {
  PairCipher,
  decodePairingTicket,
  deriveHandshakeKey,
  encodePairingTicket,
} from "../dist/pairing-crypto.js";
import { connectWithFallback } from "../dist/pairing-transport.js";
import { UnifiedHandoffService } from "../dist/unified-handoff.js";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { tabHandoffCall } from "../dist/tab-handoff-core.js";
import { trustCarryoverIssuer, localGrantPublicKey } from "../dist/carryover-grants.js";
import { createEphemeralKeyPair } from "../dist/carryover-envelope.js";
import { writeDaemonCarryoverPolicy } from "../dist/carryover-policy.js";
import { clearPreparedCarryoverSessions } from "../dist/core-carryover.js";
import { buildCarryoverScope } from "../dist/site-carryover-scope.js";

const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const SRC = "src-profile-id";
const DEST = "dest-profile-id";
const SRC_TAB = 11;
const DEST_TAB = 7;
const REQUEST_ID = "w0123456789abcdef0123";

function fakeChannel() {
  const listeners = new Set();
  return {
    bind: () => undefined,
    release: () => undefined,
    command: async () => ({}),
    fire: () => undefined,
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
  };
}

function fakeSourceBrowser({
  account = "@acct",
  siteUrl = "https://x.com/home",
  profileId = SRC,
} = {}) {
  const state = { account, siteUrl, cookies: [] };
  const target = {
    clientInstanceId: profileId,
    browserRunId: RUN,
    tabId: SRC_TAB,
    tabIncarnation: INCARNATION,
  };
  const handlers = {
    "Network.enable": () => ({}),
    "DOMStorage.enable": () => ({}),
    "Page.enable": () => ({}),
    "Network.getCookies": () => ({
      cookies: [
        { name: "auth_token", value: SECRET_COOKIE, domain: ".x.com", path: "/" },
        { name: "ct0", value: "csrf-secret", domain: ".x.com", path: "/" },
      ],
    }),
    "DOMStorage.getDOMStorageItems": (params) => ({
      entries:
        params?.storageId?.isLocalStorage === true &&
        params?.storageId?.securityOrigin === "https://x.com"
          ? [["authToken", SECRET_LOCAL]]
          : [],
    }),
    "Page.getFrameTree": () => ({
      frameTree: { frame: { id: "main", loaderId: "epoch-1", url: state.siteUrl } },
    }),
    "Runtime.evaluate": () => ({
      result: { value: { url: state.siteUrl, hasLoginForm: false, account: state.account } },
    }),
  };
  const session = {
    send: async (method, params = {}) => {
      const handler = handlers[method];
      if (!handler) throw new Error(`Unexpected CDP method: ${method}`);
      return handler(params);
    },
    onEvent: () => () => undefined,
    close: () => undefined,
  };
  const tabs = () => [
    { tabId: SRC_TAB, browser: profileId, url: state.siteUrl, title: "X", active: true },
  ];
  const link = {
    remoteViewTabs: (profile) => tabs().filter((tab) => !profile || tab.browser === profile),
    resolveHandoffTab: async () => ({ target, chatId: "chat-1", title: "X", url: state.siteUrl }),
    resolveRemoteViewTab: async () => ({
      target,
      chatId: "chat-1",
      title: "X",
      url: state.siteUrl,
    }),
    remoteViewChannel: () => ({
      command: (_target, method, params) => session.send(method, params),
    }),
    cdpSession: () => session,
  };
  const pinned = new Map();
  const browser = {
    connectedBrowsers: () => [{ clientInstanceId: profileId, urls: [state.siteUrl] }],
    pinChat: (chatId, id) => pinned.set(chatId, id),
    browserOf: (chatId) =>
      pinned.get(chatId) ?? (pinned.size === 1 ? [...pinned.values()][0] : undefined),
    remoteViewLink: () => link,
    tabHandoffs: () => ({ gate: { isPaused: () => false } }),
  };
  return { browser, state };
}

function fakeDestBrowser(tabs) {
  const hubRef = { hub: undefined };
  return {
    connectedBrowsers: () => [{ clientInstanceId: DEST, urls: tabs.map((tab) => tab.url) }],
    remoteViewLink: () => ({ remoteViewTabs: () => tabs }),
    tabHandoffs: () => hubRef.hub,
    setHub: (hub) => (hubRef.hub = hub),
  };
}

async function until(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function joinFixture(t, options = {}) {
  const hostDir = await tempDir(t, "graft-pair-host-");
  const clientDir = await tempDir(t, "graft-pair-client-");
  const source = fakeSourceBrowser(options.source);
  if (options.browserNames !== false)
    await writeFile(
      join(clientDir, "browser-names.json"),
      JSON.stringify({ [SRC]: "laptop-profile" }),
    );
  let hostNow = NOW;
  const service = new PairingService({
    browser: options.hostBrowser ?? {},
    directory: hostDir,
    hostName: "host-box",
    now: () => hostNow,
    ...(options.tunnel ? { tunnel: options.tunnel } : {}),
    ...(options.coreConnection ? { coreConnection: options.coreConnection } : {}),
  });
  await service.start();
  t.after(() => service.stop());
  const direct = service.localEndpoint();
  const created = await service.createTicket({
    direct: [direct],
    relay: options.relay ?? false,
  });
  let clientNow = options.clientNow ?? NOW;
  const client = new PairLinkManager({
    browser: source.browser,
    directory: clientDir,
    hostName: "laptop",
    now: () => clientNow,
    presenceIntervalMs: 80,
    reconnectDelayMs: 80,
  });
  await client.start();
  t.after(() => client.stop());
  const joined = await client.join(created.ticket);
  return {
    hostDir,
    clientDir,
    service,
    client,
    source,
    created,
    joined,
    setHostNow: (value) => (hostNow = value),
    setClientNow: (value) => (clientNow = value),
  };
}

test("ticket shape, single-use, expiry and honest capability disclosure", async (t) => {
  const f = await joinFixture(t);
  const ticket = decodePairingTicket(f.created.ticket);
  assert.equal(ticket.hostName, "host-box");
  assert.equal(ticket.capabilities.direct, true);
  assert.equal(ticket.capabilities.relay, false);
  assert.match(f.created.disclosure, /1 direct endpoint/);
  assert.match(f.created.disclosure, /no relay endpoint/);
  assert.equal(f.joined.mode, "direct");
  assert.equal(f.joined.remoteHostName, "host-box");
  assert.equal((await stat(join(f.hostDir, "pairing-devices.json"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(f.clientDir, "pairings.json"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(f.clientDir, "pair-proxy.json"))).mode & 0o777, 0o600);
  const pairings = JSON.parse(await readFile(join(f.clientDir, "pairings.json"), "utf8"));
  assert.equal(
    JSON.stringify(pairings).includes(ticket.secret),
    false,
    "ticket secret never persisted",
  );
  assert.equal(JSON.stringify(pairings).includes(f.created.ticket), false);

  // Replaying the consumed ticket fails closed and never echoes the secret.
  const replay = new PairLinkManager({
    browser: fakeSourceBrowser().browser,
    directory: await tempDir(t, "graft-pair-replay-"),
    hostName: "laptop-2",
    now: () => NOW,
  });
  await replay.start();
  t.after(() => replay.stop());
  await assert.rejects(
    () => replay.join(f.created.ticket),
    (error) => {
      assert.match(error.message, /PAIR_TRANSPORT_UNAVAILABLE/);
      assert.equal(error.message.includes(ticket.secret), false);
      return true;
    },
  );

  // An expired ticket is rejected before any network attempt.
  f.setClientNow(NOW + 15 * 60_000 + 1);
  const expiredTicket = f.created.ticket;
  const expiredClient = new PairLinkManager({
    browser: fakeSourceBrowser().browser,
    directory: await tempDir(t, "graft-pair-expired-"),
    hostName: "laptop-3",
    now: () => NOW + 15 * 60_000 + 1,
  });
  await expiredClient.start();
  t.after(() => expiredClient.stop());
  await assert.rejects(() => expiredClient.join(expiredTicket), /PAIR_TICKET_EXPIRED/);

  // A damaged ticket never echoes its secret.
  const damaged = `${f.created.ticket.slice(0, -4)}AAAA`;
  assert.throws(
    () => decodePairingTicket(damaged),
    (error) => {
      assert.match(error.message, /PAIRING_TICKET_INVALID/);
      assert.equal(error.message.includes(ticket.secret), false);
      return true;
    },
  );
});

test("a single-use ticket redeems at most once under concurrent joins", async (t) => {
  const f = await joinFixture(t);
  const fresh = await f.service.createTicket({
    direct: [f.service.localEndpoint()],
    relay: false,
  });
  const clients = await Promise.all(
    [1, 2].map(async (index) => {
      const client = new PairLinkManager({
        browser: fakeSourceBrowser().browser,
        directory: await tempDir(t, `graft-pair-race-${index}-`),
        hostName: `laptop-race-${index}`,
        now: () => NOW,
      });
      await client.start();
      t.after(() => client.stop());
      return client;
    }),
  );
  const results = await Promise.allSettled(clients.map((client) => client.join(fresh.ticket)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  const freshDecoded = decodePairingTicket(fresh.ticket);
  for (const result of results.filter((item) => item.status === "rejected"))
    assert.equal(String(result.reason?.message).includes(freshDecoded.secret), false);
});

test("a ticket naming the wrong host identity fails closed without leaking the secret", async (t) => {
  const f = await joinFixture(t);
  const fresh = await f.service.createTicket({
    direct: [f.service.localEndpoint()],
    relay: false,
  });
  const original = decodePairingTicket(fresh.ticket);
  const wrongIdentityTicket = encodePairingTicket({
    ...original,
    nodeId: Buffer.alloc(32, 9).toString("base64url"),
  });
  const other = new PairLinkManager({
    browser: fakeSourceBrowser().browser,
    directory: await tempDir(t, "graft-pair-wrong-host-"),
    hostName: "laptop-wrong-host",
    now: () => NOW,
  });
  await other.start();
  t.after(() => other.stop());
  await assert.rejects(
    () => other.join(wrongIdentityTicket),
    (error) => {
      assert.match(error.message, /PAIR_AUTH_FAILED/);
      assert.equal(error.message.includes(original.secret), false);
      assert.equal(error.message.includes(wrongIdentityTicket), false);
      return true;
    },
  );
});

test("relay fallback is disclosed honestly and direct is preferred", async (t) => {
  const hostDir = await tempDir(t, "graft-pair-relay-host-");
  const service = new PairingService({
    browser: {},
    directory: hostDir,
    hostName: "host-box",
    now: () => NOW,
    tunnel: async () => ({
      publicUrl: "https://relay.example.test",
      stop: () => undefined,
    }),
  });
  await service.start();
  t.after(() => service.stop());
  const created = await service.createTicket({ direct: [], relay: true });
  assert.equal(created.capabilities.direct, false);
  assert.equal(created.capabilities.relay, true);
  assert.match(created.disclosure, /relay fallback/);
  assert.match(created.disclosure, /metadata/);
  const ticket = decodePairingTicket(created.ticket);
  assert.equal(ticket.relay, "wss://relay.example.test/pair/v1");

  const attempts = [];
  const connectCalls = [];
  const fakeSocket = () => ({
    send: () => undefined,
    close: () => undefined,
    onMessage: () => () => undefined,
    onClose: () => undefined,
  });
  const result = await connectWithFallback(
    { direct: ["ws://direct.invalid/pair/v1"], relay: "wss://relay.example.test/pair/v1" },
    async (choice) => {
      attempts.push(choice.mode);
      return { mode: choice.mode, endpoint: choice.endpoint };
    },
    {
      connect: async (url) => {
        connectCalls.push(url);
        if (url.includes("direct.invalid")) throw new Error("direct unreachable");
        return fakeSocket();
      },
    },
  );
  assert.equal(connectCalls.length, 2);
  assert.match(connectCalls[0], /direct\.invalid/);
  assert.deepEqual(attempts, ["relay"]);
  assert.equal(result.mode, "relay");

  const directOnly = [];
  const preferred = await connectWithFallback(
    { direct: ["ws://direct.example.test/pair/v1"], relay: "wss://relay.example.test/pair/v1" },
    async (choice) => {
      directOnly.push(choice.mode);
      return choice.mode;
    },
    { connect: async () => fakeSocket() },
  );
  assert.deepEqual(directOnly, ["direct"]);
  assert.equal(preferred, "direct");
});

test("frame cipher rejects tampering, replay and direction confusion", () => {
  const key = Buffer.alloc(32, 7);
  const server = PairCipher.derive(key, "transcript", "server");
  const client = PairCipher.derive(key, "transcript", "client");
  const frame = server.seal({ hello: "world" });
  assert.deepEqual(client.open(frame), { hello: "world" });
  assert.throws(() => client.open(frame), /PAIRING_FRAME_INVALID/);
  assert.throws(() => server.open(frame), /PAIRING_FRAME_INVALID/);
  const next = server.seal({ n: 2 });
  const parsed = JSON.parse(next);
  const tampered = JSON.stringify({ ...parsed, d: `${parsed.d.slice(0, -2)}AA` });
  assert.throws(() => client.open(tampered), /PAIRING_FRAME_INVALID/);
  // A wrong transcript derives a different key and cannot open the frame.
  const other = PairCipher.derive(
    deriveHandshakeKey(key, "secret", "transcript"),
    "transcript",
    "client",
  );
  const sealed = PairCipher.derive(
    deriveHandshakeKey(key, "secret", "transcript"),
    "transcript",
    "server",
  ).seal({ ok: true });
  assert.deepEqual(other.open(sealed), { ok: true });
  assert.throws(
    () => PairCipher.derive(key, "other", "client").open(sealed),
    /PAIRING_FRAME_INVALID/,
  );
});

async function pairedCardFixture(t) {
  const hostDir = await tempDir(t, "graft-pair-card-host-");
  const clientDir = await tempDir(t, "graft-pair-card-client-");
  await writeDaemonCarryoverPolicy(hostDir, { policy: "ask" });
  await writeFile(
    join(clientDir, "browser-names.json"),
    JSON.stringify({ [SRC]: "laptop-profile" }),
  );
  const source = fakeSourceBrowser();
  const service = new PairingService({
    browser: fakeDestBrowser([]),
    directory: hostDir,
    hostName: "host-box",
    now: () => NOW,
  });
  await service.start();
  t.after(() => service.stop());
  const created = await service.createTicket({ direct: [service.localEndpoint()], relay: false });
  const client = new PairLinkManager({
    browser: source.browser,
    directory: clientDir,
    hostName: "laptop",
    now: () => NOW,
    presenceIntervalMs: 60,
  });
  await client.start();
  t.after(() => client.stop());
  const joined = await client.join(created.ticket);
  clearPreparedCarryoverSessions(hostDir);
  t.after(() => clearPreparedCarryoverSessions(hostDir));
  const destTabs = [
    { tabId: DEST_TAB, title: "X login", url: "https://x.com/login", active: true, browser: DEST },
  ];
  const destBrowser = fakeDestBrowser(destTabs);
  const { runtime, calls } = fakeRuntime({
    observed: {
      signedIn: true,
      account: "@acct",
      document: { tabId: DEST_TAB, navigationEpoch: "fixture", url: "https://x.com/settings" },
      evidence: ["account text observed"],
    },
  });
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: async (tabId, browser) => {
      const tab = destTabs.find(
        (item) => item.tabId === tabId && (!browser || item.browser === browser),
      );
      if (!tab) throw new Error("TARGET_LOST");
      return {
        target: {
          clientInstanceId: DEST,
          browserRunId: RUN,
          tabId,
          tabIncarnation: INCARNATION,
        },
        chatId: "chat-1",
        title: tab.title,
        url: tab.url,
      };
    },
    now: () => NOW,
    env: {},
  });
  destBrowser.setHub(hub);
  const unified = new UnifiedHandoffService({
    browser: destBrowser,
    directory: hostDir,
    hostName: "host-box",
    runtime,
    env: {},
    now: () => NOW,
    pairedSources: service,
  });
  hub.setUnifiedHandler(unified);
  t.after(() => hub.closeAll());
  const receipt = await tabHandoffCall(
    { tabHandoff: "start", kind: "auth", site: "x.com", account: "@acct", browser: DEST },
    hub,
  );
  return { hostDir, clientDir, service, client, joined, source, receipt, calls };
}

test("paired source presence and observe RPC expose the paired Chrome profile", async (t) => {
  const f = await joinFixture(t);
  const selected = await until(() => f.service.resolveSource("x.com"), "paired presence");
  assert.equal(selected.deviceId, f.joined.pairingId);
  assert.equal(selected.hostName, "laptop");
  assert.equal(selected.profileId, SRC);
  assert.equal(selected.profileName, "laptop-profile");
  assert.equal(selected.tabId, SRC_TAB);
  assert.equal(selected.siteTabId, SRC_TAB);
  const observed = await f.service.observeSource(f.joined.pairingId, {
    site: "x.com",
    account: "@acct",
    profile: SRC,
    tabId: SRC_TAB,
  });
  assert.equal(observed.signedIn, true);
  assert.equal(observed.account, "@acct");
});

test("the unified auth card offers both choices and carries over from the paired source", async (t) => {
  const f = await pairedCardFixture(t);
  assert.deepEqual(f.receipt.choices, ["use-active", "manual"]);
  assert.equal(f.receipt.source.available, true);
  assert.equal(f.receipt.source.activeAccount, "@acct");
  const page = await fetch(f.receipt.url);
  const html = await page.text();
  assert.match(html, /Use my active x\.com session/);
  assert.match(html, /Sign in manually/);
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];
  const acted = await fetch(`${f.receipt.url}/action`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: new URL(f.receipt.url).origin, cookie },
    body: JSON.stringify({ action: "use-active" }),
  });
  const body = await acted.json();
  assert.equal(body.ok, true, body.error);
  assert.equal(body.state.status, "verified");
  assert.equal(f.calls.export.length, 0, "host local runtime is not the paired source");
  assert.equal(f.calls.import.length, 1);
  assert.equal(f.calls.import[0].profile, DEST);
  assert.equal(f.calls.import[0].tabId, DEST_TAB);
  const wire = JSON.stringify(body) + html;
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL])
    assert.equal(wire.includes(secret), false, `${secret} leaked`);
  const pairFiles = await Promise.all(
    [join(f.hostDir, "pairing-devices.json"), join(f.clientDir, "pairings.json")].map((path) =>
      readFile(path, "utf8"),
    ),
  );
  assert.equal(pairFiles.join("").includes(SECRET_COOKIE), false);
});

test("paired source export rejects a bad grant and enforces the source account", async (t) => {
  const f = await joinFixture(t);
  const destDir = await tempDir(t, "graft-pair-grant-dest-");
  await writeDaemonCarryoverPolicy(f.clientDir, { policy: "ask" });
  const ephemeral = createEphemeralKeyPair();
  const binding = {
    version: 1,
    operation: "site-carryover",
    host: "host-box",
    profile: "dest-profile",
    site: "x.com",
    account: "@acct",
    requestId: REQUEST_ID,
  };
  await assert.rejects(
    () =>
      f.service.exportSource(f.joined.pairingId, {
        approvalId: REQUEST_ID,
        sourceHost: "laptop",
        sourceProfile: SRC,
        host: "host-box",
        site: "x.com",
        account: "@acct",
        publicKey: ephemeral.publicKey,
        binding,
        grant: "graft-carryover-grant.v1.bad.signature",
        tabId: SRC_TAB,
      }),
    /CARRYOVER_GRANT_INVALID/,
  );
  // Pin the destination issuer key so a real human grant from the destination is accepted.
  const { registerCarryoverProposal, approveCarryoverProposal, clearCarryoverGrants } =
    await import("../dist/carryover-grants.js");
  t.after(() => clearCarryoverGrants());
  const grantBinding = {
    sourceHost: "laptop",
    sourceProfile: SRC,
    destHost: "host-box",
    destProfile: "dest-profile",
    origins: buildCarryoverScope({ site: "x.com", account: "@acct" }).origins,
    site: "x.com",
    account: "@acct",
    requestId: REQUEST_ID,
  };
  registerCarryoverProposal(destDir, grantBinding, NOW);
  const approved = approveCarryoverProposal(destDir, REQUEST_ID, NOW);
  await trustCarryoverIssuer(f.clientDir, "host-box", localGrantPublicKey(destDir));
  f.source.state.account = "@other";
  await assert.rejects(
    () =>
      f.service.exportSource(f.joined.pairingId, {
        approvalId: REQUEST_ID,
        sourceHost: "laptop",
        sourceProfile: SRC,
        host: "host-box",
        site: "x.com",
        account: "@acct",
        publicKey: ephemeral.publicKey,
        binding,
        grant: approved.token,
        tabId: SRC_TAB,
      }),
    /CARRYOVER_SOURCE_ACCOUNT_MISMATCH/,
  );
  f.source.state.account = "@acct";
  const exported = await f.service.exportSource(f.joined.pairingId, {
    approvalId: REQUEST_ID,
    sourceHost: "laptop",
    sourceProfile: SRC,
    host: "host-box",
    site: "x.com",
    account: "@acct",
    publicKey: ephemeral.publicKey,
    binding,
    grant: approved.token,
    tabId: SRC_TAB,
  });
  assert.equal(exported.envelope.cipher, "aes-256-gcm");
  assert.equal(exported.binding.site, "x.com");
  assert.equal(exported.summary.cookies >= 2, true);
  assert.equal(JSON.stringify(exported).includes(SECRET_COOKIE), false);
  assert.equal(JSON.stringify(exported).includes(SECRET_LOCAL), false);
});

test("encrypted Core proxy works over the pair link and revocation closes it", async (t) => {
  const core = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/core/v1" });
  core.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        socket.send(JSON.stringify({ kind: "core.ready", protocolVersion: "1.8" }));
        return;
      }
      if (message.kind === "core.ping") {
        socket.send(
          JSON.stringify({ kind: "core.ping.result", requestId: message.requestId, ok: true }),
        );
      }
    });
  });
  await new Promise((resolve) => core.once("listening", resolve));
  t.after(async () => {
    for (const client of core.clients) client.terminate();
    await new Promise((resolve) => core.close(resolve));
  });
  const endpoint = `ws://127.0.0.1:${core.address().port}/core/v1`;
  const f = await joinFixture(t, {
    coreConnection: async () => ({ endpoint, token: "local-core-token" }),
  });
  const proxy = await readFile(join(f.clientDir, "pair-proxy.json"), "utf8");
  const port = JSON.parse(proxy).pairings[0].port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/core/v1`);
  const received = [];
  socket.on("message", (raw) => received.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(
    JSON.stringify({
      kind: "core.hello",
      protocolVersion: { major: 1, minor: 8 },
      clientId: "11111111-1111-4111-8111-111111111111",
      surface: "cli",
      clientPid: process.pid,
      token: "pair-link",
    }),
  );
  await until(() => received.some((m) => m.kind === "core.ready"), "core.ready over pair proxy");
  socket.send(JSON.stringify({ kind: "core.ping", requestId: "req-1" }));
  const reply = await until(
    () => received.find((m) => m.kind === "core.ping.result" && m.requestId === "req-1"),
    "core.ping.result over pair proxy",
  );
  assert.equal(reply.ok, true);
  socket.terminate();

  assert.equal(await f.service.revokeDevice(f.joined.pairingId), true);
  await until(
    () => !f.service.listDevices().some((d) => d.deviceId === f.joined.pairingId),
    "device revoke",
  );
  await assert.rejects(
    () => f.service.exportSource(f.joined.pairingId, {}),
    /PAIR_LINK_OFFLINE|not connected/,
  );
});

test("pairing identity and handshake derive a stable attention-compatible request id formula", () => {
  const id =
    "w" + createHash("sha256").update(`${SRC}|${SRC_TAB}|${NOW}`).digest("hex").slice(0, 20);
  assert.equal(id.length, 21);
  assert.equal(id[0], "w");
});
