// HTTPS public hand-off links (reverse-proxy/Tailscale base + path prefix), viewer-cookie
// reconnect grace for refresh/prefetch/WebSocket blips, cookie isolation, prompt handback/TTL/stop,
// and accessible HTML status pages for spent/refused links. Fake CDP channel only; no Chrome.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import test from "node:test";
import WebSocket from "ws";
import {
  handoffTokenFromPath,
  normalizeHandoffPublicUrl,
  parseHandoffPublicUrl,
} from "../dist/handoff-public-url.js";
import { handleCoreHandoff, TabHandoffHub } from "../dist/tab-handoff.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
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
  };
}

const resolver = async (tabId) => ({
  target: target(tabId),
  chatId: "chat-1",
  title: "Example <Tab>",
});

function pageRequest(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function viewerSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("error", reject);
    socket.on("open", () => resolve({ socket, messages }));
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

function cookieFrom(response) {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = /graft_handoff_viewer=([^;]+)/.exec(value ?? "");
  assert.ok(match, "viewer page sets the hand-off viewer cookie");
  return `graft_handoff_viewer=${match[1]}`;
}

function localBaseFrom(handle) {
  const index = handle.url.indexOf("/handoff/");
  assert.ok(index > 0);
  return handle.url.slice(0, index);
}

test("public hand-off base URLs validate strictly and preserve a path prefix", () => {
  assert.equal(
    normalizeHandoffPublicUrl("https://Graft.Example.Test/prefix/"),
    "https://graft.example.test/prefix",
  );
  assert.equal(
    normalizeHandoffPublicUrl("https://graft.example.test"),
    "https://graft.example.test",
  );
  const parsed = parseHandoffPublicUrl("https://graft.example.test/graft/");
  assert.equal(parsed.url, "https://graft.example.test/graft");
  assert.equal(parsed.host, "graft.example.test");
  assert.equal(parsed.pathPrefix, "/graft");
  assert.equal(
    normalizeHandoffPublicUrl("http://127.0.0.1:4000/prefix"),
    "http://127.0.0.1:4000/prefix",
  );
  for (const bad of [
    "http://graft.example.test",
    "ftp://graft.example.test",
    "https://user:pass@graft.example.test",
    "https://graft.example.test/?token=1",
    "https://graft.example.test/#frag",
    "https://graft.example.test/a/../b",
    "https://graft.example.test/with space",
  ])
    assert.throws(() => normalizeHandoffPublicUrl(bad), /HANDOFF_PUBLIC_URL_INVALID/);
  assert.equal(handoffTokenFromPath("/graft/handoff/tok_1", ["/graft"]), "tok_1");
  assert.equal(handoffTokenFromPath("/handoff/tok_1", ["/graft"]), "tok_1");
  assert.equal(handoffTokenFromPath("/other/handoff/tok_1", ["/graft"]), undefined);
  assert.equal(handoffTokenFromPath("/graft/handoff/bad token", ["/graft"]), undefined);
});

test("public URL produces an HTTPS link with path prefix and accepts public Host on page/socket", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const probe = await hub.start({ tabId: 40 });
    const localBase = localBaseFrom(probe);
    hub.stop(probe.id);
    await wait(60);
    const handle = await hub.start({
      tabId: 41,
      publicUrl: "https://graft.example.test/graft",
    });
    assert.match(handle.url, /^https:\/\/graft\.example\.test\/graft\/handoff\/[A-Za-z0-9_-]+$/);
    assert.equal(handle.publicUrl, "https://graft.example.test/graft");
    assert.equal(hub.list()[0].url, handle.url);
    const token = handle.url.split("/").pop();
    const withPrefix = await pageRequest(`${localBase}/graft/handoff/${token}`, {
      headers: { host: "graft.example.test" },
    });
    assert.equal(withPrefix.status, 200);
    assert.match(withPrefix.body, /Hand Back/);
    assert.match(String(withPrefix.headers["set-cookie"]), /Secure/);
    const stripped = await pageRequest(`${localBase}/handoff/${token}`, {
      headers: { host: "graft.example.test" },
    });
    assert.equal(stripped.status, 200, "a proxy that strips the prefix still works");
    const wrongHost = await pageRequest(`${localBase}/graft/handoff/${token}`, {
      headers: { host: "evil.example.test" },
    });
    assert.equal(wrongHost.status, 421);
    assert.match(String(wrongHost.headers["content-type"]), /text\/html/);
    assert.match(wrongHost.body, /Wrong host/);
    const wrongPrefix = await pageRequest(`${localBase}/other/handoff/${token}`, {
      headers: { host: "graft.example.test" },
    });
    assert.equal(wrongPrefix.status, 410);
    assert.match(String(wrongPrefix.headers["content-type"]), /text\/html/);
    const ws = await viewerSocket(
      `${localBase.replace("http://", "ws://")}/graft/handoff/${token}`,
      { headers: { host: "graft.example.test" } },
    );
    await nextMessage(ws.messages, "state");
    ws.socket.send(JSON.stringify({ type: "handback" }));
    await wait(60);
    const spent = await pageRequest(`${localBase}/graft/handoff/${token}`, {
      headers: { host: "graft.example.test" },
    });
    assert.equal(spent.status, 410, "the spent public link still answers 410, not wrong-host");
    assert.match(String(spent.headers["content-type"]), /text\/html/);
  } finally {
    await hub.closeAll();
  }
});

test("viewer cookie keeps the hand-off alive across prefetch, refresh and a WebSocket blip", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 51 });
    const key = `${CLIENT}/${RUN}/51/${INCARNATION}`;
    const prefetch = await pageRequest(handle.url);
    assert.equal(prefetch.status, 200);
    const cookie = cookieFrom(prefetch);
    const refreshBefore = await pageRequest(handle.url, { headers: { cookie } });
    assert.equal(refreshBefore.status, 200, "a link prefetch/refresh does not spend the ticket");
    assert.equal(hub.gate.state(key), "awaiting-viewer");

    const wsUrl = handle.url.replace("http://", "ws://");
    const first = await viewerSocket(wsUrl, { headers: { cookie } });
    await nextMessage(first.messages, "state");
    assert.equal(hub.gate.state(key), "live");
    first.socket.close();
    await wait(60);
    assert.equal(hub.gate.state(key), "reconnecting");
    assert.equal(hub.gate.isPaused(key), true, "the agent stays paused during the grace window");
    assert.equal(hub.list().length, 1);
    const refreshLive = await pageRequest(handle.url, { headers: { cookie } });
    assert.equal(refreshLive.status, 200, "tab refresh reuses the viewer cookie");
    const second = await viewerSocket(wsUrl, { headers: { cookie } });
    await nextMessage(second.messages, "state");
    assert.equal(hub.gate.state(key), "live", "the same cookie reconnects the same session");
    assert.equal(hub.list().length, 1);
    second.socket.send(JSON.stringify({ type: "handback" }));
    await wait(60);
    assert.equal(hub.gate.state(key), "running");
    assert.equal(hub.list().length, 0);
    const spent = await pageRequest(handle.url, { headers: { cookie } });
    assert.equal(spent.status, 410);
  } finally {
    await hub.closeAll();
  }
});

test("expired links renew the same lease; unauthenticated old links cannot regain control", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 52, reconnectGraceSeconds: 0.05 });
    const key = `${CLIENT}/${RUN}/52/${INCARNATION}`;
    const page = await pageRequest(handle.url);
    const cookie = cookieFrom(page);
    const wsUrl = handle.url.replace("http://", "ws://");
    const first = await viewerSocket(wsUrl, { headers: { cookie } });
    await nextMessage(first.messages, "state");
    first.socket.close();
    await wait(150);
    assert.equal(hub.gate.isPaused(key), true, "grace expiry leaves the human lease held");
    const sibling = `${CLIENT}/${RUN}/99/${INCARNATION}`;
    assert.equal(await hub.gate.waitResumed(sibling, 5), true, "unrelated tab still runs");
    assert.equal(hub.list().length, 0);
    const expired = await pageRequest(handle.url, { headers: { cookie } });
    assert.equal(expired.status, 410);
    assert.match(String(expired.headers["content-type"]), /text\/html/);
    const cookieless = await pageRequest(handle.url);
    assert.equal(cookieless.status, 410);
    await assert.rejects(viewerSocket(wsUrl, { headers: { cookie } }), /401|410/);
    await assert.rejects(viewerSocket(wsUrl), /401|410/);
    assert.match(expired.body, /same tab and browser profile to renew/i);
    const renewed = await hub.start({ tabId: 52 });
    assert.equal(renewed.id, handle.id, "the human request ID survives URL rotation");
    assert.notEqual(renewed.url, handle.url);
    const replacement = await viewerSocket(renewed.url.replace("http://", "ws://"));
    await nextMessage(replacement.messages, "state");
    replacement.socket.send(JSON.stringify({ type: "handback" }));
    await wait(65);
    assert.equal(hub.gate.isPaused(key), false);
  } finally {
    await hub.closeAll();
  }
});

test("explicit handback, stop and TTL expiry end promptly without waiting for grace", async () => {
  let now = 1_800_000_000_000;
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver, now: () => now });
  try {
    const handle = await hub.start({ tabId: 53, reconnectGraceSeconds: 60 });
    const key = `${CLIENT}/${RUN}/53/${INCARNATION}`;
    const page = await pageRequest(handle.url);
    const cookie = cookieFrom(page);
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"), {
      headers: { cookie },
    });
    await nextMessage(messages, "state");
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(40);
    assert.equal(hub.gate.state(key), "running");
    assert.equal(hub.list().length, 0);
    assert.equal((await pageRequest(handle.url, { headers: { cookie } })).status, 410);

    const stopped = await hub.start({ tabId: 54, reconnectGraceSeconds: 60 });
    assert.equal(hub.stop(stopped.id), true);
    assert.equal(hub.gate.state(`${CLIENT}/${RUN}/54/${INCARNATION}`), "running");
    assert.equal((await pageRequest(stopped.url)).status, 410);

    const expiring = await hub.start({ tabId: 55, ttlSeconds: 5, reconnectGraceSeconds: 60 });
    now += 6_000;
    assert.deepEqual(hub.sweep(), [expiring.id]);
    assert.equal(hub.gate.state(`${CLIENT}/${RUN}/55/${INCARNATION}`), "running");
    assert.equal((await pageRequest(expiring.url)).status, 410);
  } finally {
    await hub.closeAll();
  }
});

test("viewer cookies are isolated per session and refuse wrong/cookieless upgrades", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const a = await hub.start({ tabId: 61, reconnectGraceSeconds: 60 });
    const b = await hub.start({ tabId: 62, reconnectGraceSeconds: 60 });
    const pageA = await pageRequest(a.url);
    const pageB = await pageRequest(b.url);
    const cookieA = cookieFrom(pageA);
    const cookieB = cookieFrom(pageB);
    const wsA = a.url.replace("http://", "ws://");
    const wsB = b.url.replace("http://", "ws://");
    const firstA = await viewerSocket(wsA, { headers: { cookie: cookieA } });
    await nextMessage(firstA.messages, "state");
    firstA.socket.close();
    await wait(40);
    const wrongPage = await pageRequest(b.url, { headers: { cookie: cookieA } });
    assert.equal(wrongPage.status, 403);
    assert.match(String(wrongPage.headers["content-type"]), /text\/html/);
    await assert.rejects(
      viewerSocket(wsB, { headers: { cookie: cookieA } }),
      /401/,
      "session A's cookie cannot open session B",
    );
    const goodB = await viewerSocket(wsB, { headers: { cookie: cookieB } });
    await nextMessage(goodB.messages, "state");
    const refreshedA = await pageRequest(a.url, { headers: { cookie: cookieA } });
    assert.equal(refreshedA.status, 200);
    const noCookie = await pageRequest(a.url);
    assert.equal(noCookie.status, 410);
    await assert.rejects(viewerSocket(wsA), /401/);
    goodB.socket.send(JSON.stringify({ type: "handback" }));
    await wait(30);
    hub.stop(a.id);
  } finally {
    await hub.closeAll();
  }
});

test("spent and refused links return clean accessible HTML status pages, never raw JSON", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 71 });
    const token = handle.url.split("/").pop();
    const page = await pageRequest(handle.url);
    const cookie = cookieFrom(page);
    const ws = await viewerSocket(handle.url.replace("http://", "ws://"), {
      headers: { cookie },
    });
    await nextMessage(ws.messages, "state");
    ws.socket.close();
    await wait(40);
    const spent = await pageRequest(handle.url);
    assert.equal(spent.status, 410);
    assert.match(String(spent.headers["content-type"]), /text\/html/);
    assert.match(spent.body, /<html lang="en">/);
    assert.match(spent.body, /<main>/);
    assert.match(spent.body, /<h1>/);
    assert.match(spent.body, /Graft hand-off/);
    assert.match(spent.body, /expired|already been opened/i);
    assert.doesNotMatch(spent.body, /\{"error"/);
    assert.equal(spent.body.includes(token), false, "no token is echoed");
    assert.match(spent.body, /--graft-canvas/);
    const crossSite = await pageRequest(handle.url, {
      headers: { cookie, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
    });
    assert.equal(crossSite.status, 403);
    assert.match(String(crossSite.headers["content-type"]), /text\/html/);
    assert.match(crossSite.body, /Cross-site request refused/);
    hub.stop(handle.id);
  } finally {
    await hub.closeAll();
  }
});

test("core.handoff start returns publicUrl and reconnect grace in structured output", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const messages = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send(text) {
        messages.push(JSON.parse(text));
      },
    };
    const requestId = randomUUID();
    assert.equal(
      handleCoreHandoff(
        socket,
        {
          kind: "core.handoff",
          requestId,
          handoff: "start",
          tabId: 81,
          publicUrl: "https://graft.example.test/prefix",
          reconnectGraceSeconds: 5,
        },
        hub,
      ),
      true,
    );
    for (let i = 0; i < 200 && !messages.length; i++) await wait(10);
    const reply = messages.find((message) => message.requestId === requestId);
    assert.ok(reply?.result, "core.handoff answered");
    assert.match(
      reply.result.url,
      /^https:\/\/graft\.example\.test\/prefix\/handoff\/[A-Za-z0-9_-]+$/,
    );
    assert.equal(reply.result.publicUrl, "https://graft.example.test/prefix");
    assert.equal(reply.result.reconnectGraceMs, 5000);
  } finally {
    await hub.closeAll();
  }
});

test("relay restart restores the exact-tab lease but not the expiring URL or viewer cookie", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-relay-restart-"));
  const key = `${CLIENT}/${RUN}/56/${INCARNATION}`;
  let currentUrl = "https://work.example.test/login";
  const resolveTarget = async (tabId) => ({ ...(await resolver(tabId)), url: currentUrl });
  const first = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget, dataDirectory: directory });
  let next;
  try {
    const old = await first.start({ tabId: 56 });
    const original = await viewerSocket(old.url.replace("http://", "ws://"));
    await nextMessage(original.messages, "state");
    const raw = readFileSync(join(directory, "remote-view-leases.json"), "utf8");
    assert.equal(JSON.parse(raw)[0].requestId, old.id);
    assert.equal(raw.includes("login"), false, "persist only the origin, not login URLs");
    await first.closeAll();

    next = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget, dataDirectory: directory });
    assert.equal(next.gate.isPaused(key), true);
    const renewed = await next.start({ tabId: 56 });
    assert.equal(renewed.id, old.id);
    assert.notEqual(renewed.url, old.url);
    const page = await pageRequest(renewed.url);
    const cookie = cookieFrom(page);
    const viewer = await viewerSocket(renewed.url.replace("http://", "ws://"), {
      headers: { cookie },
    });
    await nextMessage(viewer.messages, "state");
    const refreshed = await viewerSocket(renewed.url.replace("http://", "ws://"), {
      headers: { cookie },
    });
    await nextMessage(refreshed.messages, "state");
    await wait(20);
    assert.notEqual(viewer.socket.readyState, WebSocket.OPEN, "refresh fences the old socket");
    currentUrl = "https://other.example.test/";
    refreshed.socket.send(JSON.stringify({ type: "handback" }));
    await nextMessage(refreshed.messages, "error");
    assert.equal(next.gate.isPaused(key), true, "a different origin did not release the hold");
    currentUrl = "https://work.example.test/inbox";
    refreshed.socket.send(JSON.stringify({ type: "handback" }));
    await wait(65);
    assert.equal(next.gate.isPaused(key), false);
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, "remote-view-leases.json"), "utf8")),
      [],
    );
  } finally {
    await next?.closeAll();
    await first.closeAll();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("tab viewer cookies are path-scoped and spent links refuse mismatched cookies", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 72, reconnectGraceSeconds: 60 });
    const token = handle.url.split("/").pop();
    const page = await pageRequest(handle.url);
    assert.equal(page.status, 200);
    const raw = String(page.headers["set-cookie"] ?? "");
    assert.match(
      raw,
      new RegExp(`Path=/handoff/${token}(?:;|$)`),
      "cookie is scoped to its link path",
    );
    const cookie = cookieFrom(page);

    const ws = await viewerSocket(handle.url.replace("http://", "ws://"), {
      headers: { cookie },
    });
    await nextMessage(ws.messages, "state");

    const wrong = await pageRequest(handle.url, {
      headers: { cookie: "graft_handoff_viewer=another-session-cookie" },
    });
    assert.equal(wrong.status, 403, "a spent link refuses a mismatched viewer cookie");
    assert.match(wrong.body, /another session/i);
    const stalePlusGood = await pageRequest(handle.url, {
      headers: { cookie: `graft_handoff_viewer=stale-legacy-cookie; ${cookie}` },
    });
    assert.equal(
      stalePlusGood.status,
      200,
      "a leftover host-wide cookie does not mask the matching one",
    );
    ws.socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await hub.closeAll();
  }
});

test("public path-prefix handoff links scope the viewer cookie to the prefixed path", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const probe = await hub.start({ tabId: 72 });
    const localBase = localBaseFrom(probe);
    hub.stop(probe.id);
    await wait(60);
    const handle = await hub.start({
      tabId: 73,
      publicUrl: "https://graft.example.test/graft",
      reconnectGraceSeconds: 60,
    });
    assert.match(handle.url, /^https:\/\/graft\.example\.test\/graft\/handoff\//);
    const token = handle.url.split("/").pop();
    const page = await pageRequest(`${localBase}/graft/handoff/${token}`, {
      headers: { host: "graft.example.test" },
    });
    assert.equal(page.status, 200);
    const raw = String(page.headers["set-cookie"] ?? "");
    assert.match(raw, new RegExp(`Path=/graft/handoff/${token}(?:;|$)`));
    assert.match(raw, /Secure/);
  } finally {
    await hub.closeAll();
  }
});
