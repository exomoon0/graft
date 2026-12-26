// The extension side of `graft settings`: native.settings requests validate, persist every
// group under the engine's storage keys, resolve defaults (default-on flags stay on), and
// return the complete AgentSettings reply. Bundled source under a fake chrome.storage; no Chrome.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import test from "node:test";

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(values);
        const names = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(names.map((name) => [name, values.get(name)]));
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) values.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
      },
      onChanged: { addListener() {} },
    },
    session: {
      async get() {
        return {};
      },
      async set() {},
      onChanged: { addListener() {} },
    },
  };
}

async function loadModule(directory, storage) {
  const outfile = join(directory, "native-worker-settings.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/native-worker-settings.ts", import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  globalThis.chrome = {
    storage,
    tabs: {
      query: async () => [],
      ungroup: async () => undefined,
      get: async () => undefined,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async () => [],
      get: async () => undefined,
      update: async () => undefined,
    },
  };
  return import(pathToFileURL(outfile).href);
}

function fakeSocket() {
  const messages = [];
  return {
    messages,
    send(text) {
      messages.push(JSON.parse(text));
    },
  };
}

async function apply(module, set, requestId = randomUUID()) {
  const socket = fakeSocket();
  const handled = module.handleSettingsMessage(
    { kind: "native.settings", requestId, ...(set ? { set } : {}) },
    socket,
  );
  assert.equal(handled, true);
  for (let i = 0; i < 400 && !socket.messages.length; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(socket.messages.length, 1);
  const reply = socket.messages[0];
  assert.equal(reply.kind, "native.settings.result");
  assert.equal(reply.requestId, requestId);
  return reply.settings;
}

test("untouched extension reports every default, including default-on flags", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-ext-settings-"));
  const previous = globalThis.chrome;
  t.after(async () => {
    globalThis.chrome = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const module = await loadModule(directory, fakeStorage());
  const settings = await apply(module, undefined);
  assert.deepEqual(settings, {
    agentInFront: false,
    hideAgentCursor: false,
    recordAgentTabs: false,
    humanLikeInput: false,
    passwordManagerAutofill: false,
    webAuthenticationProxy: false,
    permissionMode: "guard",
    tabMode: "shared-group",
    backgroundMode: true,
    handoffMode: "notify",
    handoffNotifications: true,
    overlaySweeper: false,
    implicitFeedGuard: false,
    adBlock: true,
    notificationEvents: false,
    idleTabMinutes: 15,
    parkIdleMinutes: 0,
    privateNetwork: false,
    privateNetworkPorts: [3000, 5173, 8080],
  });
});

const ALL_SETTINGS = {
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
  idleTabMinutes: 30,
  parkIdleMinutes: 5,
  privateNetwork: true,
  privateNetworkPorts: [3000, 8080],
};
const STORED_KEYS = {
  graftAgentInFront: true,
  graftHideAgentCursor: true,
  graftRecordAgentTabs: true,
  graftHumanLikeInput: true,
  "graft-allow-password-manager-autofill": true,
  graftWebAuthenticationProxy: true,
  graftPermissionMode: "read-only",
  graftBackgroundMode: false,
  graftHandoffMode: "focus",
  graftHandoffNotifications: false,
  "graft-overlay-sweeper": true,
  "graft-implicit-feed-guard": true,
  "graft-ad-block": false,
  graftNotificationEvents: true,
  "browserkit-idle-tab-minutes": 30,
  "browserkit-park-idle-minutes": 5,
  "private-network": true,
  "private-network-ports": [3000, 8080],
  "browserkit-agent-tab-groups": true,
  "browserkit-tab-mode": "separate-window",
};

test("every setting group persists under its engine storage key and reads back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-ext-settings-"));
  const previous = globalThis.chrome;
  t.after(async () => {
    globalThis.chrome = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const storage = fakeStorage();
  const module = await loadModule(directory, storage);
  const settings = await apply(module, ALL_SETTINGS);
  assert.deepEqual(settings, ALL_SETTINGS);
  for (const [key, value] of Object.entries(STORED_KEYS))
    assert.deepEqual(storage.values.get(key), value, key);
  const reread = await apply(module, {});
  assert.deepEqual(reread, settings);
});

test("tabMode ungrouped turns agent tab grouping off and another mode turns it back on", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-ext-settings-"));
  const previous = globalThis.chrome;
  t.after(async () => {
    globalThis.chrome = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const storage = fakeStorage();
  const module = await loadModule(directory, storage);
  const ungrouped = await apply(module, { tabMode: "ungrouped" });
  assert.equal(ungrouped.tabMode, "ungrouped");
  assert.equal(storage.values.get("browserkit-agent-tab-groups"), false);
  assert.equal(storage.values.get("browserkit-tab-mode"), "ungrouped");
  const shared = await apply(module, { tabMode: "shared-group" });
  assert.equal(shared.tabMode, "shared-group");
  assert.equal(storage.values.get("browserkit-agent-tab-groups"), true);
});

test("invalid native.settings requests are ignored without writing storage", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-ext-settings-"));
  const previous = globalThis.chrome;
  t.after(async () => {
    globalThis.chrome = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const storage = fakeStorage();
  const module = await loadModule(directory, storage);
  const socket = fakeSocket();
  for (const set of [
    { idleTabMinutes: 7 },
    { permissionMode: "admin" },
    { privateNetworkPorts: [0] },
    { backgroundMode: "yes" },
    { handoffMode: "always" },
    { remoteToken: "secret" },
  ]) {
    assert.equal(
      module.handleSettingsMessage(
        { kind: "native.settings", requestId: randomUUID(), set },
        socket,
      ),
      false,
    );
  }
  assert.equal(socket.messages.length, 0);
  assert.equal(storage.values.size, 0);
});
