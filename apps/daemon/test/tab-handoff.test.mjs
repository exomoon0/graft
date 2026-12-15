// Live tab hand-off: single-use tickets, the pause state machine, viewer-input mapping
// against recorded DevTools shapes, the relay lifecycle, and zero-config tunnel setup
// (PATH lookup, verified download, cache reuse, checksum refusal). No real browser here:
// the DevTools channel is faked, so frames and commands are asserted at the relay boundary.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import WebSocket from "ws";
import {
  HandoffPauseGate,
  HandoffTokenStore,
  TabHandoffHub,
  validateHandoffBind,
} from "../dist/tab-handoff.js";
import { mapViewerInput, virtualKeyCode } from "../dist/tab-handoff-input.js";
import { tabHandoffHtml } from "../dist/tab-handoff-html.js";
import {
  ensureTunnelBinary,
  extractTarballMember,
  parseBodyChecksums,
  spawnEphemeralTunnel,
  tunnelAssetFor,
} from "../dist/tab-handoff-tunnel.js";
import { BrowserCdpLink } from "../dist/browser-cdp-link.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function fakeChannel() {
  const listeners = new Set();
  const commands = [];
  const sent = [];
  return {
    commands,
    sent,
    bind: (t) => sent.push(["bind", t.tabId]),
    release: (t) => sent.push(["release", t.tabId]),
    command: async (t, method, params) => (commands.push([method, params]), {}),
    fire: (t, method, params) => commands.push([method, params]),
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
    emit: (clientId, tabId, method, params, sessionId) => {
      for (const handler of listeners) handler(clientId, tabId, method, params, sessionId);
    },
  };
}

const resolver = async (tabId) => ({
  target: target(tabId),
  chatId: "chat-1",
  title: "Example <Tab>",
});

function viewerSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("error", reject);
    socket.on("open", () => resolve({ socket, messages }));
  });
}

/** One raw HTTP page request, so Fetch Metadata headers reach the relay exactly as written. */
const CROSS_SITE_NAVIGATION = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
function pageRequest(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function nextMessage(messages, type, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find((m) => m.type === type);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received a ${type} message`);
}

async function waitForMessage(messages, predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received ${label}`);
}

test("tickets are single-use, non-spending to peek, and expire on a mocked clock", () => {
  let now = 1_000_000;
  const store = new HandoffTokenStore(() => now);
  const ticket = store.issue("s1", "tab-key", 5_000);
  assert.equal(store.peek(ticket.token)?.sessionId, "s1", "peek does not spend");
  assert.equal(store.peek(ticket.token)?.sessionId, "s1", "peek again still works");
  assert.equal(store.consume(ticket.token)?.sessionId, "s1", "first consume wins");
  assert.equal(store.consume(ticket.token), undefined, "second consume is rejected");
  assert.equal(store.peek(ticket.token), undefined, "a spent ticket is gone");
  const expiring = store.issue("s2", "tab-key", 5_000);
  now += 6_000;
  assert.equal(store.peek(expiring.token), undefined, "an expired ticket reads as gone");
  assert.equal(store.size, 0);
  const revoked = store.issue("s3", "tab-key", 60_000);
  assert.equal(store.revoke(revoked.token), true);
  assert.equal(store.consume(revoked.token), undefined, "a revoked ticket cannot upgrade");
});

test("the pause gate walks issuing, live, disconnect, reconnect and hand-back", async () => {
  const gate = new HandoffPauseGate();
  assert.equal(gate.state("k"), "running");
  assert.equal(gate.begin("k"), true);
  assert.equal(gate.begin("k"), false, "a second begin is refused");
  assert.equal(gate.state("k"), "awaiting-viewer");
  assert.equal(gate.isPaused("k"), true);
  gate.viewerConnected("k");
  assert.equal(gate.state("k"), "live");
  gate.browserDisconnected("k");
  assert.equal(gate.state("k"), "browser-disconnected");
  assert.equal(gate.isPaused("k"), true, "the agent stays paused across a browser drop");
  gate.browserReconnected("k", true);
  assert.equal(gate.state("k"), "live", "reconnect with a viewer attached resumes the cast");
  gate.browserDisconnected("k");
  gate.browserReconnected("k", false);
  assert.equal(gate.state("k"), "awaiting-viewer");
  const held = gate.waitResumed("k", 5_000);
  gate.resume("k");
  assert.equal(await held, true, "hand-back resolves held dispatch at once");
  assert.equal(gate.state("k"), "running");
  gate.begin("k");
  assert.equal(await gate.waitResumed("k", 30), false, "a held step times out inside its budget");
  gate.resume("k");
});

test("viewer input maps to the recorded DevTools payload shapes", () => {
  const viewport = { width: 1000, height: 500 };
  assert.deepEqual(mapViewerInput({ type: "mouse", action: "move", fx: 0.5, fy: 0.2 }, viewport), [
    { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 500, y: 100 } },
  ]);
  assert.deepEqual(
    mapViewerInput({ type: "mouse", action: "down", fx: 0.25, fy: 0.5, button: "right" }, viewport),
    [
      {
        method: "Input.dispatchMouseEvent",
        params: {
          type: "mousePressed",
          x: 250,
          y: 250,
          button: "right",
          clickCount: 1,
          buttons: 1,
        },
      },
    ],
  );
  assert.deepEqual(
    mapViewerInput({ type: "mouse", action: "up", fx: 0.25, fy: 0.5 }, viewport)[0].params,
    { type: "mouseReleased", x: 250, y: 250, button: "left", clickCount: 1, buttons: 0 },
  );
  assert.deepEqual(
    mapViewerInput({ type: "mouse", action: "wheel", fx: 0.1, fy: 0.9, deltaY: 120 }, viewport)[0]
      .params,
    { type: "mouseWheel", x: 100, y: 450, deltaX: 0, deltaY: 120 },
  );
  assert.deepEqual(
    mapViewerInput({ type: "key", action: "down", key: "a", code: "KeyA", text: "a" }),
    [
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          text: "a",
          unmodifiedText: "a",
        },
      },
    ],
  );
  assert.deepEqual(
    mapViewerInput({ type: "key", action: "down", key: "Enter", code: "Enter" })[0].params,
    { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  );
  assert.equal(
    mapViewerInput({ type: "key", action: "up", key: "ArrowDown", code: "ArrowDown" })[0].params
      .type,
    "keyUp",
  );
  assert.equal(virtualKeyCode("ArrowDown"), 40);
  assert.deepEqual(
    mapViewerInput(
      { type: "touch", action: "start", points: [{ fx: 0.5, fy: 0.5, id: 9 }] },
      viewport,
    ),
    [
      {
        method: "Input.dispatchTouchEvent",
        params: { type: "touchStart", touchPoints: [{ x: 500, y: 250, id: 9 }] },
      },
    ],
  );
  assert.deepEqual(mapViewerInput({ type: "handback" }), []);
  assert.throws(
    () => mapViewerInput({ type: "mouse", action: "hover" }, viewport),
    /INVALID_HANDOFF_INPUT/,
  );
  assert.throws(
    () => mapViewerInput({ type: "touch", action: "start" }, viewport),
    /INVALID_HANDOFF_INPUT/,
  );
  assert.throws(() => mapViewerInput({ type: "key", action: "down" }), /INVALID_HANDOFF_INPUT/);
  // Fractions clamp into the page instead of driving outside it.
  assert.equal(
    mapViewerInput({ type: "mouse", action: "move", fx: 2, fy: -1 }, viewport)[0].params.x,
    1000,
  );
});

test("bind validation allows loopback and named private addresses only", () => {
  assert.deepEqual(validateHandoffBind(undefined), { listen: "127.0.0.1", display: "127.0.0.1" });
  assert.deepEqual(validateHandoffBind("127.0.0.1"), { listen: "127.0.0.1", display: "127.0.0.1" });
  assert.equal(validateHandoffBind("192.168.1.20").listen, "192.168.1.20");
  assert.equal(validateHandoffBind("100.96.0.2").listen, "100.96.0.2", "mesh-VPN range allowed");
  assert.equal(validateHandoffBind("10.0.0.5").listen, "10.0.0.5");
  assert.throws(() => validateHandoffBind("0.0.0.0"), /HANDOFF_BIND_REFUSED/);
  assert.throws(() => validateHandoffBind("8.8.8.8"), /HANDOFF_BIND_REFUSED/);
  assert.throws(() => validateHandoffBind("example.com"), /HANDOFF_BIND_REFUSED/);
});

test("the viewer page carries the UI token names and values, with no external loads", () => {
  const html = tabHandoffHtml("Tab <One>");
  assert.match(html, /--graft-canvas/, "canvas token");
  assert.match(html, /--graft-font-body:13\.5px\/1\.5/, "body type from the token file");
  assert.match(html, /--graft-accent:#f2f2f2/, "accent token value");
  // A waiting or refused state wears the live state's colours; there is no needs-you colour.
  assert.doesNotMatch(html, /--graft-needs|#f5a623/, "no amber needs-you token on the viewer");
  assert.match(html, /\.dot\.live\{background:var\(--graft-accent\)\}/, "live dot is the accent");
  assert.match(
    html,
    /\.dot\.needs\{background:var\(--graft-accent\)\}/,
    "needs dot equals the live dot colour",
  );
  assert.match(html, /id="handback"/);
  assert.match(html, /Tab &#60;One&#62;/, "title is escaped");
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|https?:\/\//, "self-contained");
});

test("relay lifecycle: issue, page, upgrade spends the ticket, frames and input flow, hand-back resumes", async () => {
  const channel = fakeChannel();
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 7 });
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/handoff\/[A-Za-z0-9_-]+$/);
    const key = `${CLIENT}/${RUN}/7/${INCARNATION}`;
    assert.equal(hub.gate.state(key), "awaiting-viewer");
    assert.deepEqual(channel.sent, [["bind", 7]]);
    const page = await fetch(handle.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Hand Back/);
    assert.equal(
      hub.gate.state(key),
      "awaiting-viewer",
      "loading the page does not spend the ticket",
    );

    const wsUrl = handle.url.replace("http://", "ws://");
    const { socket, messages } = await viewerSocket(wsUrl);
    await nextMessage(messages, "state");
    assert.equal(hub.gate.state(key), "live");
    const cast = channel.commands.find(([m]) => m === "Page.startScreencast");
    assert.deepEqual(cast[1], {
      format: "jpeg",
      quality: 80,
      maxWidth: 1920,
      maxHeight: 1080,
      everyNthFrame: 1,
    });
    assert.ok(channel.commands.some(([m]) => m === "Emulation.setFocusEmulationEnabled"));
    channel.emit(
      CLIENT,
      7,
      "Page.screencastFrame",
      {
        data: "QUJD",
        sessionId: 3,
        metadata: { timestamp: 12.5, deviceWidth: 800, deviceHeight: 600 },
      },
      3,
    );
    const frame = await nextMessage(messages, "frame");
    assert.equal(frame.data, "QUJD");
    assert.equal(frame.metadata.deviceWidth, 800);
    assert.ok(
      channel.commands.some(([m, p]) => m === "Page.screencastFrameAck" && p.sessionId === 3),
      "each frame is acked so the cast keeps flowing",
    );

    socket.send(JSON.stringify({ type: "mouse", action: "down", fx: 0.25, fy: 0.5 }));
    await wait(50);
    const pressed = channel.commands.find(
      ([m, p]) => m === "Input.dispatchMouseEvent" && p.type === "mousePressed",
    );
    assert.deepEqual(pressed[1], {
      type: "mousePressed",
      x: 200,
      y: 300,
      button: "left",
      clickCount: 1,
      buttons: 1,
    });

    socket.send(JSON.stringify({ type: "key", action: "down", key: "a", code: "KeyA", text: "a" }));
    socket.send(
      JSON.stringify({ type: "touch", action: "start", points: [{ fx: 0.5, fy: 0.5, id: 1 }] }),
    );
    await wait(50);
    assert.ok(channel.commands.some(([m, p]) => m === "Input.dispatchKeyEvent" && p.text === "a"));
    assert.ok(
      channel.commands.some(
        ([m, p]) => m === "Input.dispatchTouchEvent" && p.type === "touchStart",
      ),
    );

    // Second upgrade with the spent ticket is rejected.
    await assert.rejects(viewerSocket(wsUrl), /Unexpected server response: 401/);

    socket.send(JSON.stringify({ type: "handback" }));
    await wait(80);
    assert.equal(hub.gate.state(key), "running", "hand-back resumes the agent on this tab");
    assert.equal(hub.list().length, 0);
    assert.ok(channel.commands.some(([m]) => m === "Page.stopScreencast"));
    assert.ok(channel.sent.some(([kind]) => kind === "release"));
    // Last session gone: the relay stays bound (lazy rebind only on a new address), so the
    // spent link answers 410 on the page instead of refusing the connection outright.
    await wait(100);
    assert.equal((await fetch(handle.url)).status, 410, "the bound relay answers the spent link");
  } finally {
    await hub.closeAll();
  }
});

test("a cross-site top-level navigation with a valid token loads the viewer page", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 21 });
    // What a browser sends when a person clicks the hand-off link in chat or mail.
    const clicked = await pageRequest(handle.url, { headers: CROSS_SITE_NAVIGATION });
    assert.equal(clicked.status, 200, "the click-through path loads the page");
    assert.match(clicked.body, /Hand Back/);
    const bare = await pageRequest(handle.url, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(bare.status, 200, "no Fetch Metadata mode: token-gated, not a web page");
    const key = `${CLIENT}/${RUN}/21/${INCARNATION}`;
    assert.equal(hub.gate.state(key), "awaiting-viewer", "page loads peek, never spend");
  } finally {
    await hub.closeAll();
  }
});

test("the viewer page still refuses missing, invalid and spent tokens", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 23 });
    const base = handle.url.slice(0, handle.url.indexOf("/handoff/"));
    assert.equal((await pageRequest(`${base}/handoff/`)).status, 410, "no token");
    assert.equal((await pageRequest(`${base}/handoff/nope`)).status, 410, "an invalid token");
    const crossed = await pageRequest(`${base}/handoff/nope`, { headers: CROSS_SITE_NAVIGATION });
    assert.equal(crossed.status, 410, "cross-site navigation without a valid token fails");
    const { socket } = await viewerSocket(handle.url.replace("http://", "ws://"));
    assert.equal((await pageRequest(handle.url)).status, 410, "a spent token reads as used");
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await hub.closeAll();
  }
});

test("non-navigation cross-site page requests, including mutations, are still refused", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 25 });
    const cors = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" };
    assert.equal((await pageRequest(handle.url, { headers: cors })).status, 403, "fetch load");
    const posted = await pageRequest(handle.url, {
      method: "POST",
      headers: CROSS_SITE_NAVIGATION,
    });
    assert.equal(posted.status, 403, "a cross-site form post is a mutation, not a page load");
    const navigated = await pageRequest(handle.url, { headers: CROSS_SITE_NAVIGATION });
    assert.equal(navigated.status, 200, "the refusals left the ticket unspent");
  } finally {
    await hub.closeAll();
  }
});

test("a cross-site socket upgrade is still refused and does not spend the ticket", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 27 });
    const wsUrl = handle.url.replace("http://", "ws://");
    const evil = { headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } };
    await assert.rejects(viewerSocket(wsUrl, evil), /403/, "the socket path stays origin-strict");
    const { socket, messages } = await viewerSocket(wsUrl);
    await nextMessage(messages, "state");
    await assert.rejects(viewerSocket(wsUrl), /401/, "the legitimate upgrade spends the ticket");
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await hub.closeAll();
  }
});

test("browser disconnect pauses the cast, reconnect restarts it for the same viewer", async () => {
  const channel = fakeChannel();
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 9 });
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    const key = `${CLIENT}/${RUN}/9/${INCARNATION}`;
    const castsBefore = channel.commands.filter(([m]) => m === "Page.startScreencast").length;
    hub.browserDisconnected(CLIENT);
    assert.equal(hub.gate.state(key), "browser-disconnected");
    await waitForMessage(
      messages,
      (m) => m.state === "browser-disconnected",
      "the disconnect state",
    );
    hub.browserReconnected(CLIENT);
    await waitForMessage(
      messages,
      (m) =>
        m.type === "state" &&
        m.state === "live" &&
        messages.filter((x) => x.state === "live").length >= 2,
      "the reconnected live state",
    );
    assert.equal(hub.gate.state(key), "live");
    assert.equal(
      channel.commands.filter(([m]) => m === "Page.startScreencast").length,
      castsBefore + 1,
      "the cast restarts on reconnect",
    );
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
    assert.equal(hub.gate.state(key), "running");
  } finally {
    await hub.closeAll();
  }
});

test("an expired hand-off ends on sweep and resumes the agent", async () => {
  let now = 5_000_000;
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver, now: () => now });
  try {
    const handle = await hub.start({ tabId: 11, ttlSeconds: 5 });
    const key = `${CLIENT}/${RUN}/11/${INCARNATION}`;
    assert.equal(hub.gate.isPaused(key), true);
    now += 6_000;
    assert.deepEqual(hub.sweep(), [handle.id]);
    assert.equal(hub.gate.state(key), "running");
    // The expired last session leaves the relay bound: the old link answers 410 cleanly.
    await wait(100);
    assert.equal((await fetch(handle.url)).status, 410);
  } finally {
    await hub.closeAll();
  }
});

test("held agent dispatch resumes the moment the hand-off ends", async () => {
  const socket = { readyState: WebSocket.OPEN, send: () => undefined };
  const link = new BrowserCdpLink({
    socketFor: () => socket,
    sockets: () => [socket],
    clientIdOf: () => CLIENT,
    ownerChatId: () => "chat-1",
    inventories: () => ({
      get: () => ({ tabs: [{ target: target(13), url: "https://x.test/", title: "X" }] }),
    }),
    clientIds: () => [CLIENT],
  });
  try {
    const handle = await link.startHandoff({ tabId: 13 });
    const held = link.holdTarget(target(13), 5_000);
    await wait(30);
    assert.equal(link.handoffs.stop(handle.id), true);
    assert.equal(await held, false, "holdTarget releases as soon as the tab is handed back");
    assert.equal(await link.holdTarget(target(13), 10), false, "a running tab is not held");
  } finally {
    await link.closeHandoffs();
  }
});

test("tunnel flag: spawn is mocked, a missing binary degrades to the loopback link", async () => {
  const spawned = [];
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    spawnTunnel: async (url) => (
      spawned.push(url),
      { publicUrl: "https://tunnel.test", stop: () => spawned.push("stopped") }
    ),
  });
  try {
    const handle = await hub.start({ tabId: 15, tunnel: true });
    assert.match(
      spawned[0],
      /^http:\/\/127\.0\.0\.1:\d+\/handoff\//,
      "the tunnel wraps the loopback link",
    );
    assert.equal(handle.tunnel, "https://tunnel.test");
    assert.match(handle.url, /^https:\/\/tunnel\.test\/handoff\//);
  } finally {
    await hub.closeAll();
  }
  const missing = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    spawnTunnel: async () => {
      throw new Error("tunnel binary not available: ENOENT");
    },
  });
  try {
    const handle = await missing.start({ tabId: 16, tunnel: true });
    assert.match(handle.tunnelError ?? "", /not available/);
    assert.match(
      handle.url,
      /^http:\/\/127\.0\.0\.1:/,
      "loopback link still works without a tunnel",
    );
  } finally {
    await missing.closeAll();
  }
});

test("spawnEphemeralTunnel spawns tunnel --url and parses the printed public URL", async () => {
  const calls = [];
  const fakeSpawn = (command, args) => {
    calls.push([command, args]);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    void Promise.resolve().then(() =>
      child.stderr.emit("data", Buffer.from("INF https://abc-def.trycloudflare.com ready\n")),
    );
    return child;
  };
  const tunnel = await spawnEphemeralTunnel(
    "http://127.0.0.1:9999/handoff/t",
    "cloudflared",
    fakeSpawn,
    { lookup: async () => "203.0.113.7" },
  );
  assert.equal(tunnel.publicUrl, "https://abc-def.trycloudflare.com");
  assert.deepEqual(calls, [
    ["cloudflared", ["tunnel", "--url", "http://127.0.0.1:9999/handoff/t"]],
  ]);
  tunnel.stop();

  const failing = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    void Promise.resolve().then(() => child.emit("error", new Error("spawn cloudflared ENOENT")));
    return child;
  };
  await assert.rejects(
    spawnEphemeralTunnel("http://127.0.0.1:1", "cloudflared", failing),
    /tunnel binary not available/,
  );
});

test("platform mapping covers macOS and Linux arm64/x64 and refuses the rest", () => {
  assert.equal(tunnelAssetFor("darwin", "arm64").asset, "cloudflared-darwin-arm64.tgz");
  assert.equal(tunnelAssetFor("darwin", "arm64").tarball, true);
  assert.equal(tunnelAssetFor("darwin", "x64").asset, "cloudflared-darwin-amd64.tgz");
  assert.equal(tunnelAssetFor("linux", "arm64").asset, "cloudflared-linux-arm64");
  assert.equal(tunnelAssetFor("linux", "x64").asset, "cloudflared-linux-amd64");
  assert.equal(tunnelAssetFor("linux", "x64").tarball, false);
  assert.equal(tunnelAssetFor("linux", "ia32"), undefined);
  assert.equal(tunnelAssetFor("freebsd", "x64"), undefined);
});

function fakeFetch({ assets, body = "", files = {} }) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("api.github.com"))
      return { ok: true, json: async () => ({ assets, body }) };
    const bytes = files[String(url)];
    if (!bytes) return { ok: false, status: 404 };
    return {
      ok: true,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
  impl.calls = calls;
  return impl;
}

test("ensureTunnelBinary: PATH hit short-circuits, download is verified, cache is reused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tunnel-"));
  try {
    const onPathFetch = fakeFetch({ assets: [] });
    const found = await ensureTunnelBinary({
      binDir: dir,
      fetchImpl: onPathFetch,
      findOnPath: async () => "/usr/bin/cloudflared",
    });
    assert.deepEqual(found, { command: "/usr/bin/cloudflared", source: "path" });
    assert.equal(onPathFetch.calls.length, 0);
    const bytes = Buffer.from("FAKE-BINARY");
    const fetchImpl = fakeFetch({
      assets: [
        {
          name: "cloudflared-linux-amd64",
          browser_download_url: "https://example.invalid/cloudflared-linux-amd64",
          size: bytes.length,
          digest: `sha256:${sha(bytes)}`,
        },
      ],
      files: { "https://example.invalid/cloudflared-linux-amd64": bytes },
    });
    const logs = [];
    const installed = await ensureTunnelBinary({
      binDir: dir,
      platform: "linux",
      arch: "x64",
      fetchImpl,
      findOnPath: async () => undefined,
      log: (line) => logs.push(line),
    });
    assert.equal(installed.source, "downloaded");
    assert.equal(await readFile(installed.command, "utf8"), "FAKE-BINARY");
    assert.ok((await stat(installed.command)).mode & 0o100, "installed executable");
    assert.match(logs.join("\n"), /verified sha256/);
    assert.match(logs.join("\n"), /downloading cloudflared-linux-amd64 \(11 bytes\)/);
    const callsBefore = fetchImpl.calls.length;
    const cached = await ensureTunnelBinary({
      binDir: dir,
      platform: "linux",
      arch: "x64",
      fetchImpl,
      findOnPath: async () => undefined,
    });
    assert.equal(cached.source, "cache", "a verified cache copy is reused without downloading");
    assert.equal(fetchImpl.calls.length, callsBefore);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureTunnelBinary refuses a checksum mismatch and installs nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tunnel-"));
  try {
    const bytes = Buffer.from("EVIL-BINARY");
    const fetchImpl = fakeFetch({
      assets: [
        {
          name: "cloudflared-linux-amd64",
          browser_download_url: "https://example.invalid/bin",
          digest: `sha256:${"0".repeat(64)}`,
        },
      ],
      files: { "https://example.invalid/bin": bytes },
    });
    await assert.rejects(
      ensureTunnelBinary({
        binDir: dir,
        platform: "linux",
        arch: "x64",
        fetchImpl,
        findOnPath: async () => undefined,
      }),
      /TUNNEL_CHECKSUM_MISMATCH/,
    );
    await assert.rejects(stat(join(dir, "cloudflared")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function tarGz(member, content) {
  const header = Buffer.alloc(512);
  header.write(member, 0, "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write(content.length.toString(8).padStart(11, "0") + "\0", 124, "utf8");
  header.write("0", 156, "utf8");
  header.write("ustar\0", 257, "utf8");
  const data = Buffer.from(content);
  const padded = Buffer.alloc(Math.max(512, Math.ceil(data.length / 512) * 512));
  data.copy(padded);
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

test("macOS tarball: the published body checksum covers the extracted binary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tunnel-"));
  try {
    const inner = Buffer.from("MAC-FAKE-BINARY");
    const archive = tarGz("cloudflared", inner);
    assert.deepEqual([...extractTarballMember(archive, "cloudflared")], [...inner]);
    assert.equal(
      parseBodyChecksums("x: abc cloudflared-darwin-arm64.tgz: " + sha(inner)).get(
        "cloudflared-darwin-arm64.tgz",
      ),
      sha(inner),
    );
    const fetchImpl = fakeFetch({
      assets: [
        {
          name: "cloudflared-darwin-arm64.tgz",
          browser_download_url: "https://example.invalid/mac.tgz",
        },
      ],
      body: `SHA256 Checksums:\ncloudflared-darwin-arm64.tgz: ${sha(inner)}`,
      files: { "https://example.invalid/mac.tgz": archive },
    });
    const installed = await ensureTunnelBinary({
      binDir: dir,
      platform: "darwin",
      arch: "arm64",
      fetchImpl,
      findOnPath: async () => undefined,
    });
    assert.equal(await readFile(installed.command, "utf8"), "MAC-FAKE-BINARY");

    const wrongInner = fakeFetch({
      assets: [
        {
          name: "cloudflared-darwin-arm64.tgz",
          browser_download_url: "https://example.invalid/mac.tgz",
        },
      ],
      body: `cloudflared-darwin-arm64.tgz: ${"1".repeat(64)}`,
      files: { "https://example.invalid/mac.tgz": archive },
    });
    const dir2 = await mkdtemp(join(tmpdir(), "graft-tunnel-"));
    try {
      await assert.rejects(
        ensureTunnelBinary({
          binDir: dir2,
          platform: "darwin",
          arch: "arm64",
          fetchImpl: wrongInner,
          findOnPath: async () => undefined,
        }),
        /TUNNEL_CHECKSUM_MISMATCH/,
      );
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureTunnelBinary refuses an unsupported platform with an actionable error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tunnel-"));
  try {
    await assert.rejects(
      ensureTunnelBinary({
        binDir: dir,
        platform: "linux",
        arch: "ia32",
        fetchImpl: fakeFetch({ assets: [] }),
        findOnPath: async () => undefined,
      }),
      /TUNNEL_UNSUPPORTED_PLATFORM/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
