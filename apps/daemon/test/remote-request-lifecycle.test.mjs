// One typed cross-device request lifecycle: stable id across attention/approvals/NDJSON/MCP/
// remote-view, profile-scoped preview exchange bridged to rv1 sessions, one-tab pause, and
// fail-closed wrong-profile/offline/denied handback checks. Fake CDP only; no Chrome.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvalRows } from "../dist/approvals.js";
import { installAttention, handoffEvent } from "../dist/attention-runtime.js";
import { createHandoffNotifier } from "../dist/handoff-notify.js";
import { signViewerSessionToken } from "../dist/remote-session-token.js";
import { startRemoteViewServer } from "../dist/remote-view-server.js";
import { RemoteViewStore } from "../dist/remote-view-store.js";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";
import {
  CLIENT,
  RUN,
  INCARNATION,
  targetKey,
  wait,
  fakeChannel,
  fakeViewer,
  makeConfig,
  makeHub,
  makeTabs,
} from "./remote-view-helpers.mjs";

const OTHER = "44444444-4444-4444-8444-444444444444";
const SECRET = "0123456789abcdef0123456789abcdef";
const T0 = new Date("2026-12-17T10:00:00.000Z");

function entry(overrides = {}) {
  return {
    id: "w0123456789abcdef0123",
    state: "waiting",
    message: "Please sign in",
    kind: "auth",
    since: "2026-12-17T09:59:00.000Z",
    tabId: 11,
    url: "https://www.example.com/login?token=secret#frag",
    clientInstanceId: CLIENT,
    profile: "eval",
    ...overrides,
  };
}

function tempDir(t) {
  return mkdtemp(join(tmpdir(), "graft-request-lifecycle-")).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function call(base, path, { method = "GET", headers = {}, body } = {}) {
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

function tabs() {
  return [
    {
      tabId: 11,
      title: "Mail",
      url: "https://www.example.com/login",
      active: true,
      browser: CLIENT,
    },
    { tabId: 12, title: "Docs", url: "https://docs.example/", active: false, browser: CLIENT },
    { tabId: 21, title: "Other", url: "https://other.example/", active: false, browser: OTHER },
  ];
}

async function integratedServer(t, { env = {}, config, list = tabs() } = {}) {
  const dir = await tempDir(t);
  const cdp = fakeChannel();
  const gate = new HandoffPauseGate();
  const server = await startRemoteViewServer({
    cdp,
    gate,
    directory: dir,
    env: { GRAFT_REMOTE_SESSION_SECRET: SECRET, ...env },
    config: config ?? makeConfig(),
    now: () => T0.getTime(),
    resolveTarget: async (tabId, browser) => {
      const tab = list.find(
        (item) => item.tabId === tabId && (!browser || item.browser === browser),
      );
      if (!tab) throw new Error("TARGET_LOST");
      return {
        target: {
          clientInstanceId: tab.browser,
          browserRunId: RUN,
          tabId,
          tabIncarnation: INCARNATION,
        },
        chatId: "chat-1",
        title: tab.title,
      };
    },
    listTabs: (browser) => list.filter((tab) => !browser || tab.browser === browser),
  });
  t.after(() => server.close());
  return { dir, cdp, gate, server, list };
}

async function previewExchange(server, requestId, action = "open") {
  const origin = server.origin;
  return call(server.url, `/remote-view/requests/${requestId}/exchange`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
}

test("one typed request id is emitted by attention, approvals NDJSON shape, MCP event and push preview", async (t) => {
  const directory = await tempDir(t);
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => [
        {
          clientInstanceId: CLIENT,
          tabId: 11,
          url: "https://www.example.com/login?token=secret",
          profile: "eval",
          handoff: { message: "Please sign in", startedAt: 1_700_000_000_000, kind: "auth" },
        },
      ],
      answerHandoff: () => true,
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  t.after(() => runtime.close());
  const [queued] = runtime.queue.list();
  assert.match(queued.id, /^w[0-9a-f]{20}$/);
  assert.equal(queued.request.id, queued.id);
  assert.equal(queued.request.profile.id, CLIENT);
  assert.equal(queued.request.profile.name, "eval");
  assert.equal(queued.request.expected.origin, "https://www.example.com");

  const [row] = approvalRows([queued], Date.now());
  assert.equal(row.requestId, queued.id);
  assert.equal(row.id, queued.id);
  assert.equal(row.profile, CLIENT);
  assert.equal(row.request.id, queued.id);
  assert.equal(row.request.state, "waiting");

  const event = handoffEvent(queued, T0);
  assert.equal(event.id, queued.id);
  assert.equal(event.requestId, queued.id);
  assert.equal(event.request.id, queued.id);

  const posted = [];
  const notifier = createHandoffNotifier({
    directory,
    env: {
      GRAFT_HANDOFF_NOTIFY: JSON.stringify({
        provider: "webhook",
        url: "https://hooks.example.test/graft",
        remoteViewBaseUrl: "https://graft.example.test",
        allowedSites: ["example.com"],
      }),
    },
    autoSchedule: false,
    deps: {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      post: async (pinned, headers, body) => {
        posted.push(JSON.parse(body));
        return { status: 200, location: "" };
      },
      now: () => T0,
      log: () => undefined,
    },
  });
  t.after(() => notifier.close());
  const outcome = await notifier.notify(queued, T0);
  assert.equal(outcome.requestId, queued.id, "the push/preview id is the same request id");
  assert.equal(posted[0].requestId, queued.id);
  assert.match(posted[0].link, new RegExp(`/remote-view/requests/${queued.id}$`));
  const preview = await new RemoteViewStore(directory, () => T0.getTime()).preview(queued.id, T0);
  assert.equal(preview.requestId, queued.id);
  assert.equal(preview.profile, CLIENT);
  assert.equal(preview.tabId, 11);
});

test("preview exchange bridges to an rv1 interactive session for the exact profile+tab, one-shot", async (t) => {
  const fx = await integratedServer(t);
  const store = new RemoteViewStore(fx.dir, () => T0.getTime());
  const id = "w0123456789abcdef0123";
  await store.create(entry(), id, T0, 600);
  const opened = await previewExchange(fx.server, id, "open");
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.requestId, id);
  assert.equal(opened.json.viewerUrl, "/remote-view");
  assert.ok(opened.json.sessionToken.startsWith("rv1."), "bridged to the interactive token");
  assert.match(
    String(opened.headers["set-cookie"]),
    /graft_rv_session=.*HttpOnly; SameSite=Strict/,
  );
  assert.equal(fx.server.hub.listSessions().length, 1);
  const [session] = fx.server.hub.listSessions();
  assert.equal(session.tabId, 11);

  // The same request cannot be exchanged open twice.
  const again = await previewExchange(fx.server, id, "open");
  assert.equal(again.status, 409);

  // A signed v1 preview token is accepted by the interactive /api/session for the same record.
  const v1Id = "w1123456789abcdef0123";
  await store.create(entry({ id: v1Id, tabId: 12, url: "https://docs.example/" }), v1Id, T0, 600);
  await store.exchange(v1Id, "open", T0);
  const token = signViewerSessionToken(SECRET, v1Id, { now: T0 }).token;
  const page = await call(fx.server.origin, "/remote-view");
  const csrf = /graft_rv_csrf=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1];
  assert.ok(csrf);
  const bridged = await call(fx.server.origin, "/remote-view/api/session", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      cookie: `graft_rv_csrf=${csrf}`,
      "x-graft-csrf": csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  assert.equal(bridged.status, 200, bridged.text);
  assert.equal(bridged.json.tabId, 12);
  assert.ok(bridged.json.ticket);
});

test("preview exchange fails closed for offline profile, profile mismatch, denied profile and bad state", async (t) => {
  const fx = await integratedServer(t);
  const store = new RemoteViewStore(fx.dir, () => T0.getTime());
  const offline = "w2123456789abcdef0123";
  await store.create(entry({ id: offline, clientInstanceId: OTHER, tabId: 11 }), offline, T0, 600);
  const offlineRes = await previewExchange(fx.server, offline, "open");
  assert.equal(offlineRes.status, 503);
  assert.match(offlineRes.json.error, /offline|tab is gone/);

  // A changed page state refuses to open the request.
  const changed = "w3123456789abcdef0123";
  await store.create(
    entry({ id: changed, tabId: 12, url: "https://docs.example/" }),
    changed,
    T0,
    600,
  );
  fx.list.find((tab) => tab.tabId === 12).url = "https://evil.example/phish";
  const changedRes = await previewExchange(fx.server, changed, "open");
  assert.equal(changedRes.status, 409, changedRes.text);
  assert.match(changedRes.json.error, /expected page state/);

  // Host-level profile allowlist refuses a request for another profile.
  const denied = await integratedServer(t, {
    env: { GRAFT_REMOTE_VIEW_PROFILES: OTHER },
    config: makeConfig({ allowedProfiles: [OTHER] }),
  });
  const deniedStore = new RemoteViewStore(denied.dir, () => T0.getTime());
  const deniedId = "w4123456789abcdef0123";
  await deniedStore.create(entry({ id: deniedId }), deniedId, T0, 600);
  const deniedRes = await previewExchange(denied.server, deniedId, "open");
  assert.equal(deniedRes.status, 403);
  assert.match(deniedRes.json.error, /profile is not allowed/);
});

test("viewer bearer tokens are profile-scoped and cannot open another profile", async () => {
  const config = makeConfig({
    allowedProfiles: [CLIENT],
    bearerTokens: [
      {
        token: "profile-token-0123456789",
        scopes: ["view", "control"],
        profiles: [CLIENT],
        label: "profile",
      },
      {
        token: "other-token-0123456789",
        scopes: ["view", "control"],
        profiles: [OTHER],
        label: "other",
      },
    ],
  });
  const { hub } = makeHub({ config, tabs: tabs() });
  const allowed = hub.authenticateBearer("profile-token-0123456789");
  const forbidden = hub.authenticateBearer("other-token-0123456789");
  assert.equal(hub.listTabsForPrincipal(allowed).length, 2);
  assert.deepEqual(
    hub.listTabsForPrincipal(forbidden).map((tab) => tab.tabId),
    [21],
  );
  await assert.rejects(hub.createSession({ principal: forbidden, tabId: 11 }), {
    message: /profile is not allowed/,
  });
  await assert.rejects(hub.createSession({ principal: allowed, tabId: 11, browser: OTHER }), {
    message: /profile is not allowed/,
  });
  const created = await hub.createSession({ principal: allowed, tabId: 11 });
  assert.equal(created.tabId, 11);
});

test("lifecycle pauses only the affected tab and verifies expected page state on handback", async () => {
  const tabsList = makeTabs();
  const { hub, gate, tabs } = makeHub({ tabs: tabsList });
  const record = {
    requestId: "w0123456789abcdef0123",
    tabId: 11,
    profile: CLIENT,
    expectedUrl: "https://mail.example/inbox",
    expectedOrigin: "https://mail.example",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const created = await hub.openRequestSession(record);
  assert.equal(created.tabId, 11);
  const viewer = fakeViewer();
  await hub.attachViewer(created.sessionId, created.token, viewer);
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "takeover",
      seq: 1,
      epoch: hub.epoch,
      targetGen: created.targetGen,
      viewportGen: created.viewportGen,
    }),
  );
  for (let i = 0; i < 100 && hub.listLeases().length === 0; i++) await wait(5);
  for (let i = 0; i < 100; i++) {
    const state = hub.stateForSession(created.sessionId);
    if (state?.mode === "user" && !state.draining) break;
    await wait(5);
  }
  assert.equal(gate.isPaused(targetKey(11)), true);
  assert.equal(gate.isPaused(targetKey(12)), false, "the sibling tab is not paused");
  assert.equal(hub.listLeases()[0].pausedKeys.length, 1);

  tabs.find((tab) => tab.tabId === 11).url = "https://mail.example/other-account";
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "handback",
      seq: 2,
      epoch: hub.epoch,
      targetGen: created.targetGen + 1,
      viewportGen: created.viewportGen,
    }),
  );
  for (
    let i = 0;
    i < 100 && !viewer.messages.some((m) => m.message === "handback recheck failed");
    i++
  )
    await wait(5);
  assert.ok(viewer.messages.some((m) => m.message === "handback recheck failed"));
  assert.equal(gate.isPaused(targetKey(11)), true);

  tabs.find((tab) => tab.tabId === 11).url = "https://mail.example/inbox";
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "handback",
      seq: 3,
      epoch: hub.epoch,
      targetGen: created.targetGen + 1,
      viewportGen: created.viewportGen,
    }),
  );
  for (let i = 0; i < 100 && gate.isPaused(targetKey(11)); i++) await wait(5);
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.equal(hub.listLeases().length, 0);
});
