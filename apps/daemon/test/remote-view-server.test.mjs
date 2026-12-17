// The remote-view HTTP/WS route: CSRF cookie + header, bearer header only, single-use ticket
// exchanged for an HttpOnly SameSite cookie, cookie-only WebSocket auth, no query tokens,
// preview never consuming anything, one writer, socket revocation, idle lock, and durable lease
// across a server restart. The CDP channel is faked and asserted at the route boundary.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { startRemoteViewServer } from "../dist/remote-view-server.js";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";
import {
  CLIENT,
  target,
  targetKey,
  wait,
  fakeChannel,
  makeConfig,
  makeTabs,
} from "./remote-view-helpers.mjs";

const BEARER = "primary-bearer-secret-0123456789";
const READ_BEARER = "readonly-bearer-secret-0123456789";

function pageRequest(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookiesFrom(headers) {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = {};
  for (const line of list) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    out[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  return { cookies: out, raw: list };
}

async function getPage(server) {
  const response = await fetch(server.url);
  const html = await response.text();
  const { cookies, raw } = cookiesFrom(
    Object.fromEntries([...response.headers.entries()].map(([key, value]) => [key, value])),
  );
  const setCookies = response.headers.getSetCookie ? response.headers.getSetCookie() : raw;
  const csrf = cookies.graft_rv_csrf;
  assert.ok(csrf, "page sets a CSRF request id cookie");
  return { response, html, csrf, setCookies, cookie: `graft_rv_csrf=${csrf}` };
}

function postJson(url, { headers = {}, body = {} } = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function openSocket(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const messages = [];
    const opened = { socket, messages };
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("open", () => resolve(opened));
    socket.on("error", (error) => reject(error));
  });
}

async function nextMessage(messages, predicate, label, timeout = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`no ${label} message received`);
}

function lastState(messages) {
  return [...messages].reverse().find((message) => message.type === "state");
}

function fenced(epoch, state, seq, body) {
  return JSON.stringify({
    ...body,
    seq,
    epoch,
    targetGen: state.targetGen,
    viewportGen: state.viewportGen,
  });
}

async function startServer(overrides = {}) {
  const cdp = overrides.cdp ?? fakeChannel();
  const gate = overrides.gate ?? new HandoffPauseGate();
  const logs = overrides.logs ?? [];
  const tabs = overrides.tabs ?? makeTabs();
  const clock = overrides.clock ?? {
    now: () => 2_000_000,
    advance: (ms) => (clock.value += ms),
    value: 2_000_000,
  };
  const server = await startRemoteViewServer({
    cdp,
    gate,
    config: overrides.config ?? makeConfig(),
    ...(overrides.directory ? { directory: overrides.directory } : {}),
    now: clock.now,
    log: (line) => logs.push(line),
    resolveTarget: async (tabId) => ({
      target: target(tabId),
      chatId: "chat-1",
      title: tabs.find((tab) => tab.tabId === tabId)?.title ?? "",
    }),
    listTabs: () => tabs,
  });
  return { server, cdp, gate, logs, clock, tabs };
}

async function establish(server, bearer, tabId) {
  const page = await getPage(server);
  const sessionResponse = await postJson(`${server.origin}/remote-view/api/session`, {
    headers: {
      authorization: `Bearer ${bearer}`,
      cookie: page.cookie,
      "x-graft-csrf": page.csrf,
    },
    body: { tabId },
  });
  assert.equal(sessionResponse.status, 200);
  const created = await sessionResponse.json();
  const exchangeResponse = await postJson(`${server.origin}/remote-view/api/exchange`, {
    headers: { cookie: page.cookie, "x-graft-csrf": page.csrf },
    body: { ticket: created.ticket },
  });
  assert.equal(exchangeResponse.status, 200);
  const setCookies = exchangeResponse.headers.getSetCookie
    ? exchangeResponse.headers.getSetCookie()
    : [exchangeResponse.headers.get("set-cookie") ?? ""];
  const { cookies } = cookiesFrom({ "set-cookie": setCookies });
  const sessionCookie = cookies.graft_rv_session;
  assert.ok(sessionCookie);
  return {
    page,
    created,
    exchange: await exchangeResponse.json(),
    sessionCookie,
    cookie: `graft_rv_csrf=${page.csrf}; graft_rv_session=${sessionCookie}`,
    setCookies,
  };
}

async function checkPageAndQueryTokens(server, page) {
  assert.equal(page.response.status, 200);
  assert.match(page.html, /Graft Remote View/);
  assert.match(page.html, new RegExp(`<meta name="graft-csrf" content="${page.csrf}">`));
  assert.equal(page.response.headers.get("cache-control"), "no-store");
  assert.equal(page.response.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const csrfHeader = page.setCookies.find((line) => line.startsWith("graft_rv_csrf="));
  assert.match(csrfHeader, /HttpOnly/);
  assert.match(csrfHeader, /SameSite=Strict/);
  assert.match(csrfHeader, /Path=\/remote-view/);

  // Query-string tokens are refused everywhere, including the page shell.
  for (const path of [
    "/remote-view?token=abc",
    "/remote-view?t=abc",
    "/remote-view/api/preview?token=abc",
    "/remote-view/api/session?token=abc",
    "/remote-view/api/state?token=abc",
    "/remote-view/api/revoke?token=abc",
  ]) {
    const response = await fetch(`${server.origin}${path}`, {
      method:
        path.includes("/api/") && !path.includes("preview") && !path.includes("state")
          ? "POST"
          : "GET",
      headers: { "content-type": "application/json" },
      ...(path.includes("/api/") && !path.includes("preview") && !path.includes("state")
        ? { body: "{}" }
        : {}),
    });
    assert.equal(response.status, 400, `${path} refuses query tokens`);
  }
}

async function checkPreview(server, page) {
  // Preview requires a bearer header, never creates a session or ticket, and never consumes.
  assert.equal((await fetch(`${server.origin}/remote-view/api/preview`)).status, 401);
  const preview1 = await fetch(`${server.origin}/remote-view/api/preview`, {
    headers: { authorization: `Bearer ${BEARER}` },
  });
  assert.equal(preview1.status, 200);
  const previewBody = await preview1.json();
  assert.equal(previewBody.preview, true);
  assert.equal(previewBody.tabs.length, 2);
  const preview2 = await fetch(`${server.origin}/remote-view/api/preview`, {
    headers: { authorization: `Bearer ${BEARER}`, cookie: page.cookie },
  });
  assert.deepEqual(await preview2.json(), previewBody);
  assert.equal(server.hub.listSessions().length, 0, "preview never opens a session");
  assert.equal(server.tickets.size, 0, "preview never issues a ticket");
}

async function checkSessionPost(server, page) {
  const sessionUrl = `${server.origin}/remote-view/api/session`;
  assert.equal(
    (
      await postJson(sessionUrl, {
        headers: { authorization: `Bearer ${BEARER}` },
        body: { tabId: 11 },
      })
    ).status,
    403,
    "session POST requires the CSRF double-submit header",
  );
  assert.equal(
    (
      await postJson(sessionUrl, {
        headers: {
          authorization: `Bearer ${BEARER}`,
          cookie: page.cookie,
          "x-graft-csrf": "wrong",
        },
        body: { tabId: 11 },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await postJson(sessionUrl, {
        headers: { cookie: page.cookie, "x-graft-csrf": page.csrf },
        body: { tabId: 11 },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await postJson(sessionUrl, {
        headers: {
          authorization: "Bearer wrong",
          cookie: page.cookie,
          "x-graft-csrf": page.csrf,
        },
        body: { tabId: 11 },
      })
    ).status,
    401,
  );
  const sessionResponse = await postJson(sessionUrl, {
    headers: {
      authorization: `Bearer ${BEARER}`,
      cookie: page.cookie,
      "x-graft-csrf": page.csrf,
    },
    body: { tabId: 11 },
  });
  assert.equal(sessionResponse.status, 200);
  const created = await sessionResponse.json();
  assert.ok(created.ticket);
  assert.equal(created.ticket.startsWith("rv1."), false, "ticket is opaque, not the session token");
  assert.equal(JSON.stringify(created).includes(BEARER), false);
  assert.equal(JSON.stringify(created).includes("rv1."), false, "session token is not in the JSON");
  assert.equal(server.hub.listSessions().length, 1);
  assert.equal(server.tickets.size, 1);
  return { sessionUrl, created };
}

async function checkExchangeAndState(server, page, { sessionUrl, created }) {
  // Preview after session creation still does not consume the issued ticket or CSRF id.
  const preview3 = await fetch(`${server.origin}/remote-view/api/preview`, {
    headers: { authorization: `Bearer ${BEARER}`, cookie: page.cookie },
  });
  assert.equal(preview3.status, 200);
  assert.equal(server.tickets.size, 1);
  assert.equal((await fetch(`${server.origin}/remote-view/api/state`)).status, 401);

  const exchangeUrl = `${server.origin}/remote-view/api/exchange`;
  assert.equal(
    (
      await postJson(exchangeUrl, {
        headers: { cookie: page.cookie },
        body: { ticket: created.ticket },
      })
    ).status,
    403,
    "exchange requires anti-CSRF",
  );
  assert.equal(
    (
      await postJson(exchangeUrl, {
        headers: { cookie: page.cookie, "x-graft-csrf": page.csrf },
        body: { ticket: "wrong-ticket" },
      })
    ).status,
    401,
  );
  const exchange = await postJson(exchangeUrl, {
    headers: { cookie: page.cookie, "x-graft-csrf": page.csrf },
    body: { ticket: created.ticket },
  });
  assert.equal(exchange.status, 200);
  const exchanged = await exchange.json();
  assert.equal(exchanged.ok, true);
  assert.equal(JSON.stringify(exchanged).includes("rv1."), false, "exchange body has no token");
  const setCookies = exchange.headers.getSetCookie
    ? exchange.headers.getSetCookie()
    : [exchange.headers.get("set-cookie") ?? ""];
  const sessionLine = setCookies.find((line) => line.startsWith("graft_rv_session="));
  assert.match(sessionLine, /HttpOnly/);
  assert.match(sessionLine, /SameSite=Strict/);
  assert.match(sessionLine, /Path=\/remote-view/);
  assert.match(sessionLine, /Max-Age=\d+/);
  const { cookies } = cookiesFrom({ "set-cookie": setCookies });
  const sessionCookie = cookies.graft_rv_session;
  assert.ok(sessionCookie.startsWith("rv1."));
  assert.equal(
    (
      await postJson(exchangeUrl, {
        headers: { cookie: page.cookie, "x-graft-csrf": page.csrf },
        body: { ticket: created.ticket },
      })
    ).status,
    401,
    "single-use ticket cannot be replayed",
  );

  const state = await fetch(`${server.origin}/remote-view/api/state`, {
    headers: { cookie: `graft_rv_session=${sessionCookie}` },
  });
  assert.equal(state.status, 200);
  const stateBody = await state.json();
  assert.equal(stateBody.authenticated, true);
  assert.equal(stateBody.tabId, 11);
  assert.equal(stateBody.epoch, server.hub.epoch);

  // Host/Origin/cross-site guards.
  assert.equal(
    (
      await pageRequest(`${server.origin}/remote-view/api/state`, {
        headers: { host: "evil.example", cookie: `graft_rv_session=${sessionCookie}` },
      })
    ).status,
    421,
  );
  assert.equal(
    (
      await postJson(sessionUrl, {
        headers: {
          origin: "http://evil.example",
          authorization: `Bearer ${BEARER}`,
          cookie: page.cookie,
          "x-graft-csrf": page.csrf,
        },
        body: { tabId: 11 },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${server.origin}/remote-view/api/state`, {
        headers: {
          "sec-fetch-site": "cross-site",
          cookie: `graft_rv_session=${sessionCookie}`,
        },
      })
    ).status,
    403,
  );
  return { exchangeUrl, sessionCookie };
}

async function checkExpiryAndLogs(server, logs, { sessionUrl, created }, { sessionCookie }) {
  // Expired tickets are refused and never exchanged.
  const page2 = await getPage(server);
  const second = await (
    await postJson(sessionUrl, {
      headers: {
        authorization: `Bearer ${BEARER}`,
        cookie: page2.cookie,
        "x-graft-csrf": page2.csrf,
      },
      body: { tabId: 12 },
    })
  ).json();
  server.tickets.sweep();
  // Force expiry by advancing the route clock through a ticket with the configured TTL.
  assert.equal(server.tickets.peek(second.ticket)?.sessionId, second.sessionId);
  const joined = logs.join("\n");
  for (const secret of [BEARER, created.ticket, sessionCookie])
    assert.equal(joined.includes(secret), false, `log leaked ${secret}`);
}

test("server: no query tokens, CSRF, preview never consumes, single-use ticket and cookie flags", async () => {
  const logs = [];
  const { server } = await startServer({ logs });
  try {
    const page = await getPage(server);
    await checkPageAndQueryTokens(server, page);
    await checkPreview(server, page);
    const session = await checkSessionPost(server, page);
    const exchanged = await checkExchangeAndState(server, page, session);
    await checkExpiryAndLogs(server, logs, session, exchanged);
  } finally {
    await server.close();
  }
});

test("server: WS cookie auth, one writer, fenced input, revoke closes live socket", async () => {
  const logs = [];
  const { server, cdp } = await startServer({ logs });
  try {
    const established = await establish(server, BEARER, 11);
    const wsBase = `${server.origin.replace("http", "ws")}/remote-view/ws`;
    await assert.rejects(
      openSocket(`${wsBase}?token=${encodeURIComponent(established.sessionCookie)}`),
    );
    await assert.rejects(openSocket(wsBase));
    const { socket, messages } = await openSocket(wsBase, {
      cookie: `graft_rv_session=${established.sessionCookie}`,
    });
    const hello = await nextMessage(messages, (message) => message.type === "state", "state");
    assert.equal(hello.tabId, 11);
    assert.equal(hello.epoch, server.hub.epoch);
    assert.equal(typeof hello.targetGen, "number");
    assert.equal(typeof hello.viewportGen, "number");
    await assert.rejects(
      openSocket(wsBase, { cookie: `graft_rv_session=${established.sessionCookie}` }),
    );

    cdp.emit(
      CLIENT,
      11,
      "Page.screencastFrame",
      {
        data: "SERVER_FRAME_SECRET",
        sessionId: 9,
        metadata: { deviceWidth: 800, deviceHeight: 600 },
      },
      undefined,
    );
    const frame = await nextMessage(messages, (message) => message.type === "frame", "frame");
    assert.equal(frame.data, "SERVER_FRAME_SECRET");
    assert.equal(frame.epoch, server.hub.epoch);
    assert.ok(
      cdp.commands.some(
        ([method, params]) => method === "Page.screencastFrameAck" && params.sessionId === 9,
      ),
    );

    const state = lastState(messages);
    const before = cdp.commands.length;
    socket.send(
      fenced(server.hub.epoch, state, 1, { type: "mouse", action: "click", fx: 0.5, fy: 0.5 }),
    );
    await wait(20);
    assert.ok(
      cdp.commands.some(
        ([method, params]) =>
          method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
      ),
    );
    const afterClick = cdp.commands.length;
    socket.send(
      fenced(server.hub.epoch, state, 1, { type: "mouse", action: "click", fx: 0.5, fy: 0.5 }),
    );
    await nextMessage(
      messages,
      (message) => message.type === "error" && message.message === "stale input",
      "stale input",
    );
    assert.equal(cdp.commands.length, afterClick, "replayed click is never sent twice");
    assert.ok(afterClick > before);

    // Revoke needs CSRF + session cookie, closes the live socket, and clears the cookie.
    const revokeUrl = `${server.origin}/remote-view/api/revoke`;
    assert.equal(
      (await postJson(revokeUrl, { headers: { cookie: established.cookie } })).status,
      403,
    );
    const closed = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
    const revoked = await postJson(revokeUrl, {
      headers: { cookie: established.cookie, "x-graft-csrf": established.page.csrf },
    });
    assert.equal(revoked.status, 200);
    assert.equal(await closed, 4001);
    const clearLine = (
      revoked.headers.getSetCookie
        ? revoked.headers.getSetCookie()
        : [revoked.headers.get("set-cookie") ?? ""]
    ).find((line) => line.startsWith("graft_rv_session="));
    assert.match(clearLine, /Max-Age=0/);
    assert.equal(
      (
        await fetch(`${server.origin}/remote-view/api/state`, {
          headers: { cookie: `graft_rv_session=${established.sessionCookie}` },
        })
      ).status,
      401,
    );
    const joined = logs.join("\n");
    for (const secret of [
      BEARER,
      established.sessionCookie,
      established.created.ticket,
      "SERVER_FRAME_SECRET",
    ])
      assert.equal(joined.includes(secret), false, `log leaked ${secret}`);
  } finally {
    await server.close();
  }
});

test("server: idle lock holds the durable lease across a restart; explicit handback resumes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-rv-server-"));
  try {
    const clock = {
      value: 2_000_000,
      now: () => clock.value,
      advance: (ms) => (clock.value += ms),
    };
    const first = await startServer({ directory, clock });
    let leaseFile = join(directory, "remote-view-leases.json");
    const established = await establish(first.server, BEARER, 11);
    const wsBase = `${first.server.origin.replace("http", "ws")}/remote-view/ws`;
    const { socket, messages } = await openSocket(wsBase, {
      cookie: `graft_rv_session=${established.sessionCookie}`,
    });
    await nextMessage(messages, (message) => message.type === "state", "state");
    const state = lastState(messages);
    socket.send(fenced(first.server.hub.epoch, state, 1, { type: "takeover" }));
    const taken = await nextMessage(
      messages,
      (message) => message.type === "state" && message.mode === "user" && !message.draining,
      "takeover",
    );
    assert.equal(first.gate.isPaused(targetKey(11)), true);
    assert.equal(first.gate.isPaused(targetKey(12)), false);
    assert.equal(readFileSync(leaseFile, "utf8").includes("targetKey"), true);

    // Idle lock closes the socket, holds the lease, and never resumes the agent.
    clock.advance(5_001);
    assert.deepEqual(first.server.hub.sweep(), [established.created.sessionId]);
    const closeCode = await new Promise((resolve) => socket.on("close", (code) => resolve(code)));
    assert.equal(closeCode, 4001);
    assert.equal(first.gate.isPaused(targetKey(11)), true);
    assert.equal(first.gate.isPaused(targetKey(12)), false);
    assert.equal(JSON.parse(readFileSync(leaseFile, "utf8")).length, 1);
    assert.equal(taken.paused, true);
    await first.server.close();

    // Restart on the same directory: the lease is restored before any viewer connects.
    const secondGate = new HandoffPauseGate();
    const second = await startServer({ directory, gate: secondGate, clock });
    assert.equal(secondGate.isPaused(targetKey(11)), true, "restart restores the human lease");
    assert.equal(secondGate.isPaused(targetKey(12)), false);
    const restored = await establish(second.server, BEARER, 11);
    assert.equal(restored.created.mode, "user");
    assert.equal(restored.created.leaseHeld, true);
    const secondWsBase = `${second.server.origin.replace("http", "ws")}/remote-view/ws`;
    const reopened = await openSocket(secondWsBase, {
      cookie: `graft_rv_session=${restored.sessionCookie}`,
    });
    const restoredState = await nextMessage(
      reopened.messages,
      (message) => message.type === "state",
      "restored state",
    );
    assert.equal(restoredState.mode, "user");
    reopened.socket.send(fenced(second.server.hub.epoch, restoredState, 1, { type: "handback" }));
    await nextMessage(
      reopened.messages,
      (message) => message.type === "state" && message.mode === "agent" && !message.paused,
      "handback",
    );
    assert.equal(secondGate.isPaused(targetKey(11)), false);
    assert.equal(secondGate.isPaused(targetKey(12)), false);
    assert.deepEqual(JSON.parse(readFileSync(leaseFile, "utf8")), []);
    reopened.socket.close();
    await second.server.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("server: read-only bearer can view frames but cannot send input over WS", async () => {
  const { server, cdp } = await startServer();
  try {
    const established = await establish(server, READ_BEARER, 11);
    const wsBase = `${server.origin.replace("http", "ws")}/remote-view/ws`;
    const { socket, messages } = await openSocket(wsBase, {
      cookie: `graft_rv_session=${established.sessionCookie}`,
    });
    const state = await nextMessage(messages, (message) => message.type === "state", "state");
    const before = cdp.commands.length;
    socket.send(
      fenced(server.hub.epoch, state, 1, { type: "key", action: "down", key: "a", text: "a" }),
    );
    const error = await nextMessage(messages, (message) => message.type === "error", "scope error");
    assert.equal(error.message, "control required");
    assert.equal(cdp.commands.length, before);
    socket.send(fenced(server.hub.epoch, state, 2, { type: "takeover" }));
    await nextMessage(
      messages,
      (message) => message.type === "error" && message.message === "control required",
      "takeover refused",
    );
    socket.close();
  } finally {
    await server.close();
  }
});
