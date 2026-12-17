// Two-host (Mac <-> VPS fixture) cross-device continuation: HumanRequest live tab/group refs on
// the owning host, profile-pinned preview exchange both ways, and fail-closed wrong host,
// wrong profile and offline hand-back. Fake CDP/browser fixtures only; no Chrome.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { liveTabRefFromRequest } from "@graft/protocol";
import { installAttention, handoffEvent } from "../dist/attention-runtime.js";
import { approvalRows, startApprovalsServer } from "../dist/approvals.js";
import { recheckLeaseTarget } from "../dist/remote-view-lease.js";
import { startRemoteViewServer } from "../dist/remote-view-server.js";
import { RemoteViewStore } from "../dist/remote-view-store.js";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";
import {
  CLIENT,
  INCARNATION,
  RUN,
  fakeChannel,
  makeConfig,
  target,
  targetKey,
} from "./remote-view-helpers.mjs";

const OTHER = "44444444-4444-4444-8444-444444444444";
const SECRET = "0123456789abcdef0123456789abcdef";
const T0 = new Date("2026-12-18T10:00:00.000Z");

const HOSTS = [
  {
    host: "mac-fixture",
    profileId: CLIENT,
    profileName: "work",
    tabId: 11,
    url: "https://mail.example/inbox",
    groupId: 7,
    groupTitle: "Research",
  },
  {
    host: "vps-fixture",
    profileId: OTHER,
    profileName: "eval",
    tabId: 21,
    url: "https://docs.example/",
    groupId: 9,
    groupTitle: "Admin",
  },
];

function tempDir(t) {
  return mkdtemp(join(tmpdir(), "graft-continuation-")).then((dir) => {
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

function entryFor(host, overrides = {}) {
  return {
    id: `w${host.host.startsWith("mac") ? "a" : "b"}123456789abcdef0123`,
    state: "waiting",
    message: "Please sign in",
    kind: "auth",
    since: "2026-12-18T09:59:00.000Z",
    tabId: host.tabId,
    url: `${host.url}?token=urlsecret#frag`,
    clientInstanceId: host.profileId,
    profile: host.profileName,
    host: host.host,
    groupId: host.groupId,
    groupTitle: host.groupTitle,
    expected: { url: host.url, origin: new URL(host.url).origin },
    ...overrides,
  };
}

function tabsFor(host, list = []) {
  return [
    {
      tabId: host.tabId,
      title: "Live tab",
      url: host.url,
      active: true,
      browser: host.profileId,
      profile: host.profileName,
    },
    ...list,
  ];
}

async function hostFixture(t, host, options = {}) {
  const dir = await tempDir(t);
  const tabs = tabsFor(host, options.extraTabs ?? []);
  const pending = options.pending ?? [entryFor(host)];
  const runtime = installAttention({
    directory: dir,
    host: host.host,
    browser: {
      pendingTabs: () =>
        pending.map((entry) => ({
          clientInstanceId: entry.clientInstanceId,
          tabId: entry.tabId,
          url: entry.url,
          profile: entry.profile,
          host: entry.host,
          groupId: entry.groupId,
          groupTitle: entry.groupTitle,
          expected: entry.expected,
          handoff: { message: entry.message, startedAt: Date.parse(entry.since), kind: entry.kind },
        })),
      answerHandoff: () => true,
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  t.after(() => runtime.close());
  const approvals = await startApprovalsServer({
    waiting: runtime,
    hostName: options.approvalsHostName ?? host.host,
    focus: () => options.focusOk ?? true,
  });
  t.after(() => approvals.close());
  const cdp = fakeChannel();
  const gate = new HandoffPauseGate();
  const server = await startRemoteViewServer({
    cdp,
    gate,
    directory: dir,
    hostName: host.host,
    env: {
      GRAFT_REMOTE_SESSION_SECRET: SECRET,
      GRAFT_HOST_NAME: host.host,
    },
    config: makeConfig({ allowedProfiles: [host.profileId] }),
    now: () => T0.getTime(),
    resolveTarget: async (tabId, browser) => {
      const tab = tabs.find(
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
    listTabs: (browser) => tabs.filter((tab) => !browser || tab.browser === browser),
  });
  t.after(() => server.close());
  return {
    dir,
    tabs,
    runtime,
    approvals,
    server,
    store: new RemoteViewStore(dir, () => T0.getTime()),
  };
}

async function handback(fx, id) {
  return call(fx.approvals.origin, "/approvals/action", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-graft-approvals-token": fx.approvals.token,
    },
    body: JSON.stringify({ id, action: "handback" }),
  });
}

async function exchange(server, id, action = "open") {
  return call(server.url, `/remote-view/requests/${id}/exchange`, {
    method: "POST",
    headers: { origin: server.origin, "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
}

test("both hosts emit host-bound live tab/group refs and hand back only on the owning host", async (t) => {
  for (const host of HOSTS) {
    const fx = await hostFixture(t, host);
    const [queued] = fx.runtime.queue.list();
    assert.equal(queued.request.host, host.host);
    assert.deepEqual(queued.request.group, { id: host.groupId, title: host.groupTitle });
    assert.equal(queued.request.profile.id, host.profileId);
    assert.equal(queued.request.profile.name, host.profileName);
    const ref = liveTabRefFromRequest(queued.request);
    assert.deepEqual(ref, {
      host: host.host,
      profile: { id: host.profileId, name: host.profileName },
      tabId: host.tabId,
      groupId: host.groupId,
      groupTitle: host.groupTitle,
      expected: { url: host.url, origin: new URL(host.url).origin },
    });
    const [row] = approvalRows([queued], T0.getTime());
    assert.deepEqual(row.liveTab, ref);
    assert.deepEqual(row.liveGroup, {
      host: host.host,
      profile: { id: host.profileId, name: host.profileName },
      groupId: host.groupId,
      title: host.groupTitle,
      tabs: [ref],
    });
    const event = handoffEvent(queued, T0);
    assert.equal(event.request.host, host.host);
    assert.deepEqual(event.request.group, { id: host.groupId, title: host.groupTitle });

    const handed = await handback(fx, queued.id);
    assert.equal(handed.status, 200, handed.text);
    assert.equal(handed.json.focused, true);
    assert.deepEqual(handed.json.liveTab, ref);
    assert.equal(handed.json.liveGroup.groupId, host.groupId);
    assert.equal(fx.runtime.queue.list().length, 1, "handback keeps the request waiting");

    const wrongHost = await startApprovalsServer({
      waiting: fx.runtime,
      hostName: "some-other-host",
      focus: () => true,
    });
    t.after(() => wrongHost.close());
    const refused = await handback({ approvals: wrongHost }, queued.id);
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /HOST_MISMATCH/);

    const offline = await hostFixture(t, host, { focusOk: false });
    const offlineEntry = offline.runtime.queue.list()[0];
    const offlineRes = await handback(offline, offlineEntry.id);
    assert.equal(offlineRes.status, 503);
    assert.match(offlineRes.json.error, /BROWSER_OFFLINE/);
  }
});

test("cross-host preview exchange opens the owning host live tab and fails closed wrong host/profile both ways", async (t) => {
  const fixtures = new Map();
  for (const host of HOSTS) fixtures.set(host.host, await hostFixture(t, host));
  for (const host of HOSTS) {
    const owner = fixtures.get(host.host);
    const otherHost = HOSTS.find((item) => item.host !== host.host);
    const other = fixtures.get(otherHost.host);
    const entry = entryFor(host);
    await owner.store.create(entry, entry.id, T0, 600);

    // The other host has the same redacted record but must refuse to drive it.
    await other.store.create(entry, entry.id, T0, 600);
    const wrong = await exchange(other.server, entry.id, "open");
    assert.equal(wrong.status, 403, wrong.text);
    assert.match(wrong.json.error, /HOST_MISMATCH/);
    assert.equal((await other.store.lookup(entry.id, T0)).status, "pending");

    const preview = await call(owner.server.url, `/remote-view/requests/${entry.id}/preview`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.host, host.host);
    assert.equal(preview.json.groupId, host.groupId);
    assert.equal(preview.json.groupTitle, host.groupTitle);
    assert.equal(preview.json.profile, host.profileId);

    const opened = await exchange(owner.server, entry.id, "open");
    assert.equal(opened.status, 200, opened.text);
    assert.equal(opened.json.viewerUrl, "/remote-view");
    assert.ok(opened.json.sessionToken.startsWith("rv1."));
    const sessions = owner.server.hub.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].tabId, host.tabId);

    // A record bound to a profile the host did not authorize fails closed.
    const deniedId = `${entry.id.slice(0, 8)}denied123456`;
    await owner.store.create(
      entryFor(host, { id: deniedId, clientInstanceId: "missing-profile" }),
      deniedId,
      T0,
      600,
    );
    const denied = await exchange(owner.server, deniedId, "open");
    assert.equal(denied.status, 403, denied.text);
    assert.match(denied.json.error, /profile is not allowed/);

    // A record whose live tab is gone (offline browser/tab) fails closed.
    const offlineId = `${entry.id.slice(0, 8)}offline123456`;
    await owner.store.create(entryFor(host, { id: offlineId, tabId: 999 }), offlineId, T0, 600);
    const offline = await exchange(owner.server, offlineId, "open");
    assert.equal(offline.status, 503, offline.text);
    assert.match(offline.json.error, /offline|tab is gone/);
  }
});

test("lease hand-back fails closed when the host name does not match the owning host", async () => {
  const gate = new HandoffPauseGate();
  const key = targetKey(11);
  gate.begin(key);
  const lease = {
    targetKey: key,
    host: "mac-fixture",
    clientInstanceId: CLIENT,
    tabId: 11,
    title: "Mail",
    url: "https://mail.example/inbox",
    expectedUrl: "https://mail.example/inbox",
    acquiredAt: 1,
    sessionId: "session-1",
    pausedKeys: [key],
  };
  const session = { target: target(11), browserClientId: CLIENT };
  const deps = {
    resolveTarget: async () => ({ target: target(11), chatId: "chat-1", title: "Mail" }),
    listTabs: () => [
      {
        tabId: 11,
        title: "Mail",
        url: "https://mail.example/inbox",
        active: true,
        browser: CLIENT,
      },
    ],
    gate,
    hostName: "vps-fixture",
  };
  assert.equal(await recheckLeaseTarget(session, lease, deps), false);
  assert.equal(
    await recheckLeaseTarget(session, lease, { ...deps, hostName: "mac-fixture" }),
    true,
  );
});
