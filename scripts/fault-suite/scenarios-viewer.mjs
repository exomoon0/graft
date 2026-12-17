/* eslint-disable max-lines-per-function -- one independent fault-suite scenario/helper per function */
// Viewer-side fault scenarios: principals, stale links, preview bots, revoked credentials,
// cross-profile fencing, and simultaneous claims. All assertions run against the real remote-view
// HTTP/WS server and hub over loopback sockets; CDP is a fake channel so no Chrome is needed.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  buildHandoffNotificationPayload,
  handoffNotifyRequest,
} from "../../apps/daemon/dist/handoff-notify.js";
import { startRemoteViewServer as startPreviewServer } from "../../apps/daemon/dist/remote-view-preview-server.js";
import { createRemoteViewRequestId } from "../../apps/daemon/dist/remote-session-token.js";
import { RemoteViewStore } from "../../apps/daemon/dist/remote-view-store.js";
import {
  PROFILE_A,
  PROFILE_B,
  READ_TOKEN,
  TOKEN_A,
  TOKEN_B,
  cookieValue,
  establishSession,
  fenced,
  getPage,
  latestState,
  makeConfig,
  makeTabs,
  openSocket,
  postJson,
  startFixture,
  waitFor,
  waitForMessage,
} from "./helpers.mjs";

function modeOf(commands) {
  return commands.filter((entry) => entry.kind === "fire" && /Input\./.test(entry.method));
}

async function scenarioTwoProfilesTwoControllers() {
  const fixture = await startFixture();
  try {
    const a = await establishSession(fixture.server, TOKEN_A, { tabId: 11, browser: PROFILE_A });
    const b = await establishSession(fixture.server, TOKEN_B, { tabId: 21, browser: PROFILE_B });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const sa = await openSocket(fixture.server, a.sessionCookie);
    const sb = await openSocket(fixture.server, b.sessionCookie);
    await waitForMessage(sa.messages, (m) => m.type === "state", "A state");
    await waitForMessage(sb.messages, (m) => m.type === "state", "B state");
    const stateA = latestState(sa.messages);
    const stateB = latestState(sb.messages);
    sa.socket.send(fenced(stateA, 1, { type: "mouse", action: "click", fx: 0.4, fy: 0.4 }));
    sb.socket.send(fenced(stateB, 1, { type: "mouse", action: "click", fx: 0.6, fy: 0.6 }));
    await waitFor(() => modeOf(fixture.cdp.commands).length >= 4, "two clicks dispatched");
    const input = modeOf(fixture.cdp.commands);
    assert.equal(
      input.filter(
        (entry) => entry.target.clientInstanceId === PROFILE_A && entry.target.tabId === 11,
      ).length,
      2,
    );
    assert.equal(
      input.filter(
        (entry) => entry.target.clientInstanceId === PROFILE_B && entry.target.tabId === 21,
      ).length,
      2,
    );
    assert.ok(
      input.every(
        (entry) =>
          (entry.target.clientInstanceId === PROFILE_A && entry.target.tabId === 11) ||
          (entry.target.clientInstanceId === PROFILE_B && entry.target.tabId === 21),
      ),
      "each controller only drives its own profile/tab",
    );
    const duplicate = await establishSession(fixture.server, TOKEN_B, {
      tabId: 11,
      browser: PROFILE_A,
    });
    assert.equal(duplicate.status, 409, "a second controller cannot join an active tab");
    sa.socket.close();
    sb.socket.close();
  } finally {
    await fixture.close();
  }
}

async function scenarioStaleLink() {
  const fixture = await startFixture({ config: makeConfig({ sessionTtlMs: 2000 }) });
  const previewDir = await mkdtemp(join(tmpdir(), "graft-preview-stale-"));
  let now = new Date("2026-12-18T00:00:00.000Z");
  const preview = await startPreviewServer({
    directory: previewDir,
    env: { GRAFT_REMOTE_SESSION_SECRET: "fault-suite-session-secret-0123456789" },
    now: () => now,
    port: 0,
  });
  try {
    const id = createRemoteViewRequestId();
    const store = new RemoteViewStore(previewDir, () => now.getTime());
    await store.create(
      {
        id: "entry-1",
        state: "waiting",
        message: "Sign in with token=supersecret123",
        kind: "auth",
        since: now.toISOString(),
        tabId: 12,
        url: "https://user:pass@www.example.com/login?token=urlsecret#frag",
        clientInstanceId: PROFILE_A,
      },
      id,
      now,
      60,
    );
    const path = `/remote-view/requests/${id}`;
    const origin = `http://127.0.0.1:${preview.port}`;
    const fresh = await fetch(`${origin}${path}`);
    assert.equal(fresh.status, 200);
    const token = await fetch(`${origin}${path}/preview`).then((r) => r.json());
    assert.ok(!JSON.stringify(token).includes("urlsecret"));
    assert.ok(!JSON.stringify(token).includes("supersecret123"));
    now = new Date(now.getTime() + 61_000);
    const stale = await fetch(`${origin}${path}`);
    assert.equal(stale.status, 410, "expired preview link is gone");

    // Hub single-use ticket: the second exchange with the same ticket loses.
    const page = await getPage(fixture.server.origin);
    const createdResponse = await postJson(
      `${fixture.server.origin}/remote-view/api/session`,
      { tabId: 11 },
      { authorization: `Bearer ${TOKEN_A}`, cookie: page.cookie, "x-graft-csrf": page.csrf },
    );
    const created = await createdResponse.json();
    assert.equal(createdResponse.status, 200);
    const firstExchange = await postJson(
      `${fixture.server.origin}/remote-view/api/exchange`,
      { ticket: created.ticket },
      { cookie: page.cookie, "x-graft-csrf": page.csrf },
    );
    assert.equal(firstExchange.status, 200);
    const sessionCookie = cookieValue(firstExchange.headers.getSetCookie(), "graft_rv_session");
    const replayExchange = await postJson(
      `${fixture.server.origin}/remote-view/api/exchange`,
      { ticket: created.ticket },
      { cookie: page.cookie, "x-graft-csrf": page.csrf },
    );
    assert.equal(replayExchange.status, 401, "exchange ticket is single-use");
    // Preview never consumed the ticket or opened a session.
    const previewAgain = await fetch(`${fixture.server.origin}/remote-view/api/preview`, {
      headers: { authorization: `Bearer ${TOKEN_A}` },
    });
    assert.equal(previewAgain.status, 200);
    assert.equal(fixture.server.tickets.size, 0);

    const socket = await openSocket(fixture.server, sessionCookie);
    await waitForMessage(socket.messages, (m) => m.type === "state", "stale-link state");
    fixture.clock.advance(3000);
    const expiredState = await fetch(`${fixture.server.origin}/remote-view/api/state`, {
      headers: { cookie: `graft_rv_session=${sessionCookie}` },
    });
    assert.equal(expiredState.status, 401, "expired session token is refused");
    socket.socket.close();
    await assert.rejects(async () => {
      await new Promise((resolve, reject) => {
        const bad = new WebSocket(
          `${fixture.server.origin.replace(/^http/, "ws")}/remote-view/ws`,
          {
            headers: { cookie: "graft_rv_session=stale-token" },
          },
        );
        bad.once("open", resolve);
        bad.once("error", reject);
        bad.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      });
    });
  } finally {
    await preview.close();
    await rm(previewDir, { recursive: true, force: true });
    await fixture.close();
  }
}

function callLocal(base, path, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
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

async function scenarioPreviewBot() {
  const directory = await mkdtemp(join(tmpdir(), "graft-preview-bot-"));
  const now = new Date("2026-12-18T00:00:00.000Z");
  const env = {
    GRAFT_REMOTE_SESSION_SECRET: "fault-suite-session-secret-0123456789",
    GRAFT_REMOTE_VIEW_BASE_URL: "https://graft.example.test",
    GRAFT_PUBLIC_URL: "https://graft.example.test",
    GRAFT_TRUSTED_PROXIES: "127.0.0.1",
  };
  const server = await startPreviewServer({ directory, env, now: () => now, port: 0 });
  try {
    const id = createRemoteViewRequestId();
    const store = new RemoteViewStore(directory, () => now.getTime());
    await store.create(
      {
        id: "entry-bot",
        state: "waiting",
        message: "Please sign in with token=supersecret123",
        kind: "auth",
        since: now.toISOString(),
        tabId: 12,
        url: "https://user:pass@www.example.com/login?token=urlsecret#frag",
        clientInstanceId: PROFILE_A,
        routineTitle: "Sign in <b>now</b>",
      },
      id,
      now,
      600,
    );
    const localBase = `http://127.0.0.1:${server.port}`;
    const path = `/remote-view/requests/${id}`;
    const proxy = {
      host: "graft.example.test",
      "x-forwarded-host": "graft.example.test",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.9",
    };
    const ok = await callLocal(localBase, path, { headers: proxy });
    assert.equal(ok.status, 200);
    const html = ok.text;
    for (const secret of ["urlsecret", "supersecret123", "token=urlsecret", "<script>supersecret"])
      assert.ok(!html.includes(secret), `preview HTML leaked ${secret}`);
    const preview = await callLocal(localBase, `${path}/preview`, { headers: proxy });
    assert.equal(preview.status, 200);
    assert.ok(!preview.text.includes("urlsecret"));
    assert.ok(!preview.text.includes("supersecret123"));
    const wrongHost = await callLocal(localBase, path, {
      headers: { ...proxy, host: "evil.example.test", "x-forwarded-host": "evil.example.test" },
    });
    assert.equal(wrongHost.status, 421);
    const crossFetch = await callLocal(localBase, `${path}/preview`, {
      headers: {
        ...proxy,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
      },
    });
    assert.equal(crossFetch.status, 403);
    const noOrigin = await callLocal(localBase, `${path}/exchange`, {
      method: "POST",
      headers: { ...proxy, "content-type": "application/json" },
      body: JSON.stringify({ action: "open" }),
    });
    assert.equal(noOrigin.status, 403, "exchange requires Origin");
    const wrongOrigin = await callLocal(localBase, `${path}/exchange`, {
      method: "POST",
      headers: {
        ...proxy,
        origin: "https://evil.example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "open" }),
    });
    assert.equal(wrongOrigin.status, 403);
    const wrongType = await callLocal(localBase, `${path}/exchange`, {
      method: "POST",
      headers: { ...proxy, origin: "https://graft.example.test", "content-type": "text/plain" },
      body: JSON.stringify({ action: "open" }),
    });
    assert.equal(wrongType.status, 415);
    const open = await callLocal(localBase, `${path}/exchange`, {
      method: "POST",
      headers: {
        ...proxy,
        origin: "https://graft.example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "open" }),
    });
    assert.equal(open.status, 200);
    assert.ok(open.json.sessionToken.startsWith("v1."));
    assert.ok(!open.json.sessionToken.includes("?"));
    const querySession = await callLocal(
      localBase,
      `${path}/session?token=${open.json.sessionToken}`,
      {
        headers: proxy,
      },
    );
    assert.equal(querySession.status, 401, "query-string tokens are never accepted");
    const payload = buildHandoffNotificationPayload(
      { requestId: id, expiresAt: new Date(now.getTime() + 600_000).toISOString() },
      { remoteViewBaseUrl: "https://graft.example.test" },
    );
    const pushText = JSON.stringify(payload);
    for (const secret of ["urlsecret", "supersecret123", "email", "token="])
      assert.ok(!pushText.includes(secret), `push payload leaked ${secret}`);
    assert.ok(!payload.link.includes("?"));
    const request = handoffNotifyRequest(
      {
        provider: "webhook",
        remoteViewBaseUrl: "https://graft.example.test",
        allowedSites: ["example.com"],
        url: "https://hooks.example.test/notify",
        linkTtlSeconds: 600,
        timeoutMs: 5000,
        maxAttempts: 5,
        retryBaseMs: 5000,
      },
      payload,
    );
    assert.ok(!request.body.includes("urlsecret"));
    assert.ok(!request.body.includes("supersecret123"));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function scenarioRevokedCredentials() {
  const directory = await mkdtemp(join(tmpdir(), "graft-revoked-"));
  const fixture = await startFixture({ directory });
  try {
    const session = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    assert.equal(session.status, 200);
    const { socket, messages } = await openSocket(fixture.server, session.sessionCookie);
    await waitForMessage(messages, (m) => m.type === "state", "revoked state");
    const revoke = await postJson(
      `${fixture.server.origin}/remote-view/api/revoke`,
      {},
      { cookie: session.cookie, "x-graft-csrf": session.page.csrf },
    );
    assert.equal(revoke.status, 200);
    const cleared = revoke.headers.getSetCookie().join(";");
    assert.match(cleared, /graft_rv_session=;/);
    assert.match(cleared, /Max-Age=0/);
    await waitFor(() => socket.readyState === WebSocket.CLOSED, "socket closed on revoke");
    const state = await fetch(`${fixture.server.origin}/remote-view/api/state`, {
      headers: { cookie: session.cookie },
    });
    assert.equal(state.status, 401);

    const second = await establishSession(fixture.server, TOKEN_A, { tabId: 12 });
    const revoked = await postJson(
      `${fixture.server.origin}/remote-view/api/revoke`,
      {},
      { cookie: second.cookie, "x-graft-csrf": second.page.csrf },
    );
    assert.equal(revoked.status, 200);
    const staleTicket = await postJson(
      `${fixture.server.origin}/remote-view/api/exchange`,
      { ticket: second.created.ticket },
      { cookie: second.page.cookie, "x-graft-csrf": second.page.csrf },
    );
    assert.equal(staleTicket.status, 401, "revoke invalidates unspent tickets");

    const readOnly = await establishSession(fixture.server, READ_TOKEN, { tabId: 11 });
    assert.equal(readOnly.status, 200);
    const readSocket = await openSocket(fixture.server, readOnly.sessionCookie);
    const stateMessage = await waitForMessage(
      readSocket.messages,
      (m) => m.type === "state",
      "read state",
    );
    readSocket.socket.send(
      fenced(stateMessage, 1, { type: "mouse", action: "click", fx: 0.2, fy: 0.2 }),
    );
    await waitForMessage(
      readSocket.messages,
      (m) => m.type === "error" && /control required/.test(m.message),
      "control required",
    );
    assert.equal(modeOf(fixture.cdp.commands).length, 0, "view-only token must not send input");
    readSocket.socket.close();
  } finally {
    await fixture.close({ keepDirectory: true });
  }
  const rotated = await startFixture({
    directory,
    config: makeConfig({
      bearerTokens: [{ token: TOKEN_B, scopes: ["view", "control"], label: "controller-b" }],
    }),
  });
  try {
    const rotatedPage = await getPage(rotated.server.origin);
    const oldBearer = await postJson(
      `${rotated.server.origin}/remote-view/api/session`,
      { tabId: 11 },
      {
        authorization: `Bearer ${TOKEN_A}`,
        cookie: rotatedPage.cookie,
        "x-graft-csrf": rotatedPage.csrf,
      },
    );
    assert.equal(oldBearer.status, 401, "rotated-out bearer token is refused");
    const oldCookie = await fetch(`${rotated.server.origin}/remote-view/api/state`, {
      headers: { cookie: "graft_rv_session=rv1.stale.signature" },
    });
    assert.equal(oldCookie.status, 401, "old session cookie is not valid after restart");
  } finally {
    await rotated.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function scenarioCrossProfile() {
  const tabs = makeTabs();
  const config = makeConfig({
    bearerTokens: [
      { token: TOKEN_A, scopes: ["view", "control"], tabs: [11, 12, 99], label: "controller-a" },
      { token: TOKEN_B, scopes: ["view", "control"], tabs: [21], label: "controller-b" },
    ],
  });
  const fixture = await startFixture({ tabs, config });
  try {
    const session = await establishSession(fixture.server, TOKEN_A, {
      tabId: 11,
      browser: PROFILE_A,
    });
    assert.equal(session.status, 200);
    const { socket, messages } = await openSocket(fixture.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "profile A state");
    assert.equal(
      state.tabs.every((tab) => tab.browser === PROFILE_A),
      true,
    );
    socket.send(fenced(state, 1, { type: "tab", action: "switch", tabId: 21 }));
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /tab unavailable/.test(m.message),
      "cross-profile tab switch refused",
    );
    const commandsToB = fixture.cdp.commands.filter(
      (entry) => entry.target.clientInstanceId === PROFILE_B,
    );
    assert.equal(commandsToB.length, 0, "no CDP action may reach the other profile");

    // A token whose allowlist does not include profile B's tab cannot create a session there.
    const denied = await establishSession(fixture.server, TOKEN_A, {
      tabId: 21,
      browser: PROFILE_B,
    });
    assert.equal(denied.status, 404, "tab allowlist blocks cross-profile session creation");
    socket.close();
  } finally {
    await fixture.close();
  }
}

async function scenarioSimultaneousClaim() {
  const config = makeConfig({
    bearerTokens: [
      { token: TOKEN_A, scopes: ["view", "control"], tabs: [11], label: "controller-a" },
      { token: TOKEN_B, scopes: ["view", "control"], tabs: [11], label: "controller-b" },
    ],
  });
  const fixture = await startFixture({ config });
  try {
    const pageA = await getPage(fixture.server.origin);
    const pageB = await getPage(fixture.server.origin);
    const [ra, rb] = await Promise.all([
      postJson(
        `${fixture.server.origin}/remote-view/api/session`,
        { tabId: 11 },
        { authorization: `Bearer ${TOKEN_A}`, cookie: pageA.cookie, "x-graft-csrf": pageA.csrf },
      ),
      postJson(
        `${fixture.server.origin}/remote-view/api/session`,
        { tabId: 11 },
        { authorization: `Bearer ${TOKEN_B}`, cookie: pageB.cookie, "x-graft-csrf": pageB.csrf },
      ),
    ]);
    const statuses = [ra.status, rb.status].sort((left, right) => left - right);
    assert.deepEqual(statuses, [200, 409], "exactly one simultaneous claimant wins");
    const winnerResponse = ra.status === 200 ? ra : rb;
    const winnerPage = ra.status === 200 ? pageA : pageB;
    const created = await winnerResponse.json();
    const exchangeResponse = await postJson(
      `${fixture.server.origin}/remote-view/api/exchange`,
      { ticket: created.ticket },
      { cookie: winnerPage.cookie, "x-graft-csrf": winnerPage.csrf },
    );
    assert.equal(exchangeResponse.status, 200);
    const sessionCookie = cookieValue(exchangeResponse.headers.getSetCookie(), "graft_rv_session");
    const { socket, messages } = await openSocket(fixture.server, sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "claim state");
    socket.send(fenced(state, 1, { type: "takeover" }));
    socket.send(fenced(state, 2, { type: "takeover" }));
    await waitForMessage(
      messages,
      (m) => m.type === "state" && m.mode === "user" && m.draining === false,
      "takeover state",
    );
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /tab is busy/.test(m.message),
      "duplicate takeover refused",
    );
    assert.equal(fixture.server.hub.listLeases().length, 1, "one durable human lease");
    assert.equal(fixture.gate.isPaused(fixture.server.hub.listLeases()[0].targetKey), true);
    socket.close();
  } finally {
    await fixture.close();
  }
}

export const viewerScenarios = [
  ["two profiles / two controllers", scenarioTwoProfilesTwoControllers],
  ["stale link, single-use ticket and stale token", scenarioStaleLink],
  ["preview bot, ingress and redaction", scenarioPreviewBot],
  ["revoked credentials and read-only scope", scenarioRevokedCredentials],
  ["cross-profile request fencing", scenarioCrossProfile],
  ["simultaneous claim", scenarioSimultaneousClaim],
];
