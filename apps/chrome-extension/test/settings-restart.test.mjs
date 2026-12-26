import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import { build } from "esbuild";
import test from "node:test";

const profileChanges = {
  agentInFront: true,
  hideAgentCursor: true,
  recordAgentTabs: true,
  humanLikeInput: true,
  passwordManagerAutofill: true,
  webAuthenticationProxy: true,
  permissionMode: "read-only",
  backgroundMode: false,
  handoffMode: "focus",
  handoffNotifications: false,
  tabMode: "separate-window",
  overlaySweeper: true,
  implicitFeedGuard: true,
  adBlock: false,
  notificationEvents: true,
  idleTabMinutes: 0,
  parkIdleMinutes: 5,
  privateNetwork: true,
  privateNetworkPorts: [8123],
};

const turn = async (predicate) => {
  for (let n = 0; !predicate() && n < 60; n++) await tick();
  assert.ok(predicate(), "worker did not settle");
};

function fixtureStorage(profile, onStorage) {
  return {
    onChanged: { addListener: (handler) => onStorage.push(handler) },
    local: {
      async get(keys) {
        const names = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(
          names.map((key) => [key, structuredClone(profile.saved.get(key))]),
        );
      },
      async set(items) {
        const changes = {};
        for (const [key, value] of Object.entries(items)) {
          changes[key] = { oldValue: profile.saved.get(key), newValue: value };
          profile.saved.set(key, structuredClone(value));
        }
        for (const handler of onStorage) handler(changes, "local");
      },
    },
    session: { get: async () => ({}), set: async () => undefined },
  };
}

function fixtureScripting(profile, cursorPaint) {
  return {
    async executeScript(input) {
      if (input.args?.[0]?.press) cursorPaint.push(input.target.tabId);
      return [{ result: true }];
    },
    async getRegisteredContentScripts({ ids }) {
      return ids.filter((id) => profile.scripts.has(id)).map((id) => ({ id }));
    },
    async registerContentScripts(items) {
      for (const { id } of items) profile.scripts.add(id);
    },
    async unregisterContentScripts({ ids }) {
      for (const id of ids) profile.scripts.delete(id);
    },
  };
}

function sendFixtureNotification(onMessage) {
  for (const fn of onMessage)
    fn(
      { kind: "graft.native.web-notification", title: "fixture", body: "notification" },
      { id: "fixture-worker", tab: { url: "https://public.example.test/" } },
    );
}

function workerFixture(profile) {
  const onStorage = [];
  const onMessage = [];
  const tabs = new Map();
  const captures = [];
  const cursorPaint = [];
  const removes = [];
  const discards = [];
  const forwarded = [];
  globalThis.chrome = {
    storage: fixtureStorage(profile, onStorage),
    scripting: fixtureScripting(profile, cursorPaint),
    runtime: {
      id: "fixture-worker",
      onMessage: { addListener: (handler) => onMessage.push(handler) },
      sendMessage: async ({ kind, tabId }) => {
        if (kind === "recordStart") captures.push(tabId);
        return { ok: true, mimeType: "video/webm" };
      },
    },
    tabs: {
      onRemoved: { addListener() {} },
      query: async () => [],
      get: async (id) => tabs.get(id),
      sendMessage: async () => undefined,
      ungroup: async () => undefined,
      remove: async (id) => {
        removes.push(id);
        tabs.delete(id);
      },
      discard: async (id) => {
        discards.push(id);
        return { ...tabs.get(id), discarded: true };
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async () => [],
      get: async () => undefined,
      update: async () => undefined,
    },
    windows: { getLastFocused: async () => ({ id: 1, focused: true }) },
    permissions: { contains: async () => true },
    tabCapture: { getMediaStreamId: async () => "fixture-stream" },
    offscreen: { hasDocument: async () => true },
  };
  return {
    captures,
    cursorPaint,
    removes,
    discards,
    forwarded,
    tabs,
    notify: () => sendFixtureNotification(onMessage),
  };
}

async function workerBundle(t) {
  const directory = await mkdtemp(join(tmpdir(), "graft-settings-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "worker.mjs");
  await build({
    stdin: {
      resolveDir: join(import.meta.dirname, "../src"),
      loader: "ts",
      contents: [
        'export { AgentSettingsSchema } from "@graft/protocol";',
        'export { handleSettingsMessage, installProfileSettings } from "./native-worker-settings.ts";',
        'export { installWebNotifications } from "./page-tools/web-notifications-worker.ts";',
        'export { engineConfig, currentFocusPolicy } from "@browserkit/engine/engine-config";',
        'export { mayBringToFront } from "@browserkit/engine/native-browser-focus";',
        'export { showAgentCursor } from "@browserkit/engine/native-browser-cursor";',
        'export { recordChatTab } from "@browserkit/engine/native-browser-takes";',
        'export { assertTabLocks } from "@browserkit/engine/native-browser-tab-locks";',
        'export { humanOn, reloadHumanLikeInput } from "@browserkit/engine/native-browser-human-input";',
        'export { placementSpace } from "@browserkit/engine/native-browser-placement";',
        'export { agentTabGroupingEnabled } from "@browserkit/engine/native-browser-groups";',
        'export { assertBrowserNetwork, installBrowserDns, handleBrowserDnsMessage } from "@browserkit/engine/native-browser-dns";',
        'export { followGuarded } from "@browserkit/engine/native-browser-fetch";',
        'export { WebAuthnProxyManager, webAuthnProxyOptIn } from "@browserkit/engine/native-browser-webauthn-proxy";',
        'export { autofillPickPlan, pickAutofillMenu } from "@browserkit/engine/native-browser-autofill";',
        'export { sweeperOn, sweepPlan } from "@browserkit/engine/native-browser-sweeper-runtime";',
        'export { ImplicitFeedGuard } from "@browserkit/engine/observe/implicit-feed";',
        'export { reapIdleAgentTabs, trackAgentTab } from "@browserkit/engine/native-browser-tab-cleanup";',
      ].join("\n"),
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  return pathToFileURL(outfile).href;
}

async function readWrite(module, set) {
  const requestId = randomUUID();
  let reply;
  assert.equal(
    module.handleSettingsMessage(
      { kind: "native.settings", requestId, ...(set ? { set } : {}) },
      {
        send: (raw) => {
          reply = JSON.parse(raw);
        },
      },
    ),
    true,
  );
  await turn(() => reply);
  assert.equal(reply.requestId, requestId);
  return reply.settings;
}

async function verifyNetwork(module, on) {
  const publicUrl = "https://public.example.test/";
  module.installBrowserDns({
    readyState: WebSocket.OPEN,
    send(raw) {
      const { requestId, host } = JSON.parse(raw);
      globalThis.queueMicrotask(() =>
        module.handleBrowserDnsMessage({
          kind: "browser.dns.result",
          requestId,
          addresses: host === "private.example.test" ? ["192.168.0.1"] : ["93.184.216.34"],
        }),
      );
    },
  });
  await module.assertBrowserNetwork(publicUrl);
  await module.assertBrowserNetwork("http://127.0.0.1:8123/");
  if (on) {
    await assert.rejects(
      () => module.assertBrowserNetwork("https://private.example.test/"),
      /PRIVATE_NETWORK/,
    );
    await assert.rejects(
      () => module.assertBrowserNetwork("http://127.0.0.1:3000/"),
      /PRIVATE_NETWORK/,
    );
    await assert.rejects(
      () => module.assertBrowserNetwork("http://192.168.0.1:8123/"),
      /PRIVATE_NETWORK/,
    );
  } else {
    await module.assertBrowserNetwork("http://192.168.0.1:8123/");
  }
  const previous = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url) => {
    sent.push(url.href);
    return sent.length === 1
      ? new globalThis.Response(null, {
          status: 302,
          headers: { location: "http://192.168.0.1:8123/" },
        })
      : new globalThis.Response("fixture");
  };
  try {
    const navigate = () => module.followGuarded(new URL(publicUrl), {}, undefined);
    if (on) await assert.rejects(navigate, /PRIVATE_NETWORK/);
    else assert.equal(await (await navigate()).response.text(), "fixture");
    assert.equal(sent.length, on ? 1 : 2, "private redirects are refused before a request");
  } finally {
    globalThis.fetch = previous;
  }
}

async function verifyWebAuthn(module, on) {
  let attached = 0;
  let detached = 0;
  const event = { addListener() {}, removeListener() {} };
  const options = {
    api: {
      attach: async () => {
        attached++;
      },
      detach: async () => {
        detached++;
      },
      onCreateRequest: event,
      onGetRequest: event,
      onIsUvpaaRequest: event,
      onRequestCanceled: event,
    },
  };
  const proxy = new module.WebAuthnProxyManager(options);
  await proxy.setEnabled(await module.webAuthnProxyOptIn());
  assert.equal(attached, 0, "never attach without a connected executor");
  await proxy.connect(() => true);
  assert.equal(attached, Number(on));
  assert.equal(proxy.status().attached, on);
  await proxy.setEnabled(false);
  assert.equal(detached, Number(on));
  const unsupported = new module.WebAuthnProxyManager({ api: null });
  await unsupported.setEnabled(await module.webAuthnProxyOptIn(), () => true);
  assert.equal(unsupported.status().supported, false);
  assert.equal(unsupported.status().attached, false);
}

async function verifyEffects(module, fixture, pageId, toggled, advance) {
  const policy = await module.currentFocusPolicy();
  assert.deepEqual(policy, { backgroundMode: !toggled, agentInFront: toggled });
  assert.equal(module.mayBringToFront(policy), toggled);
  assert.equal(module.mayBringToFront({ ...policy, agentInFront: false }), toggled);
  assert.equal(module.mayBringToFront({ ...policy, backgroundMode: true }), toggled);
  assert.equal(await module.placementSpace({}, () => "tabs"), toggled ? "window" : "tabs");
  assert.equal(await module.agentTabGroupingEnabled(), true);
  assert.equal(await module.engineConfig.adBlock(), !toggled);
  const write = () => module.assertTabLocks(pageId, { op: "fill" });
  if (toggled) await assert.rejects(write, /PERMISSION_READ_ONLY/);
  else await write();
  await module.assertTabLocks(pageId, { op: "observe" });
  assert.equal(module.humanOn(pageId), toggled);

  module.showAgentCursor({ tabId: pageId }, 30, 40, true);
  await tick();
  assert.equal(fixture.cursorPaint.includes(pageId), !toggled);
  assert.equal(await module.recordChatTab(pageId, "fixture-capture"), toggled);
  assert.equal(fixture.captures.includes(pageId), toggled);

  const manager = module.pickAutofillMenu(
    [{ url: "https://cdn.protonpass.me/menu", left: 100, top: 250, width: 300, height: 120 }],
    { left: 100, top: 200, width: 300, height: 40 },
  );
  const autofillAllowed = await module.engineConfig.allowPasswordManagerAutofill();
  assert.equal(
    module.autofillPickPlan({ allowed: autofillAllowed }, manager, false),
    toggled ? "overlay" : undefined,
  );
  assert.equal(
    module.autofillPickPlan({ allowed: autofillAllowed }, manager, true),
    toggled ? "blocked" : undefined,
  );
  await verifyWebAuthn(module, toggled);
  await verifyNetwork(module, toggled);

  assert.equal(
    module.sweepPlan(
      {
        kindText: "Take a tour",
        covering: true,
        controls: [{ x: 3, y: 4, label: "Close" }],
      },
      { enabled: await module.sweeperOn() },
    ).swept,
    toggled,
  );
  const guard = new module.ImplicitFeedGuard();
  const feed = guard.inspect({
    enabled: await module.engineConfig.implicitFeedGuard(),
    routeUrl: "https://public.example.test/settings",
    dialogOpen: false,
    requests: [{ url: "https://public.example.test/feed", method: "GET" }],
  });
  assert.equal(feed.length, Number(toggled));
  const before = fixture.forwarded.length;
  fixture.notify();
  await tick();
  assert.equal(fixture.forwarded.length - before, Number(toggled));

  await verifyIdle(module, fixture, pageId, toggled, advance);
}

async function verifyIdle(module, fixture, pageId, toggled, advance) {
  fixture.tabs.set(pageId, { id: pageId, windowId: 1, groupId: -1, status: "complete" });
  module.trackAgentTab(pageId);
  advance(10 * 60_000);
  const younger = pageId + 1000;
  fixture.tabs.set(younger, { id: younger, windowId: 1, groupId: -1, status: "complete" });
  module.trackAgentTab(younger);
  advance(6 * 60_000);
  await module.reapIdleAgentTabs();
  assert.equal(fixture.removes.includes(pageId), !toggled, "auto-close behavior");
  assert.equal(fixture.discards.includes(pageId), toggled, "auto-park behavior");
  assert.equal(fixture.removes.includes(younger), false, "young tab is never closed");
  assert.equal(fixture.discards.includes(younger), toggled, "parking is independent of closing");
}

test("every worker setting changes runtime behavior, survives worker restart, and restores", async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => {
    globalThis.chrome = previousChrome;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const advance = (ms) => {
    now += ms;
  };
  const savedOverride = process.env.GRAFT_HUMAN_INPUT;
  delete process.env.GRAFT_HUMAN_INPUT;
  t.after(() => {
    if (savedOverride !== undefined) process.env.GRAFT_HUMAN_INPUT = savedOverride;
  });
  const profile = { saved: new Map(), scripts: new Set() };
  const bundle = await workerBundle(t);

  async function start(id) {
    const fixture = workerFixture(profile);
    const module = await import(bundle + "?" + id);
    module.installProfileSettings();
    await module.reloadHumanLikeInput();
    module.installWebNotifications(async (data) => {
      fixture.forwarded.push(data);
    });
    return { module, fixture };
  }

  const first = await start(0);
  const defaults = first.module.AgentSettingsSchema.parse({});
  assert.deepEqual(
    Object.keys(profileChanges).sort(),
    Object.keys(defaults).sort(),
    "the restart matrix must include every shipped worker setting",
  );
  assert.deepEqual(await readWrite(first.module), defaults);
  await verifyEffects(first.module, first.fixture, 101, false, advance);

  assert.deepEqual(await readWrite(first.module, profileChanges), profileChanges);
  await turn(() => profile.scripts.size === 2);
  await verifyEffects(first.module, first.fixture, 102, true, advance);

  const restarted = await start(1);
  assert.deepEqual(await readWrite(restarted.module), profileChanges);
  assert.equal(profile.scripts.size, 2, "registrations persist across restarts");
  await verifyEffects(restarted.module, restarted.fixture, 103, true, advance);

  assert.deepEqual(await readWrite(restarted.module, defaults), defaults);
  await turn(() => profile.scripts.size === 0);
  await verifyEffects(restarted.module, restarted.fixture, 104, false, advance);

  const restored = await start(2);
  assert.deepEqual(await readWrite(restored.module), defaults);
  await verifyEffects(restored.module, restored.fixture, 105, false, advance);
});
