import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AgentSettingsSchema,
  AgentSettingsUpdateSchema,
  CoreSettingsRequestSchema,
  CoreSettingsResultSchema,
  DaemonSettingsSchema,
  NativeSettingsReplySchema,
  NativeSettingsRequestSchema,
} from "../dist/index.js";

const base = {
  agentInFront: false,
  hideAgentCursor: false,
};

const defaults = {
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
};

test("passwordManagerAutofill round-trips through the real settings schemas", () => {
  const core = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: { passwordManagerAutofill: true },
  });
  assert.equal(core.set.passwordManagerAutofill, true);

  const nativeRequest = NativeSettingsRequestSchema.parse({
    kind: "native.settings",
    requestId: randomUUID(),
    set: { passwordManagerAutofill: false },
  });
  assert.equal(nativeRequest.set.passwordManagerAutofill, false);

  const reply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: { ...base, passwordManagerAutofill: true },
  });
  assert.equal(reply.settings.passwordManagerAutofill, true);

  const partial = AgentSettingsUpdateSchema.parse({ passwordManagerAutofill: true });
  assert.equal(partial.passwordManagerAutofill, true);
});

test("older replies without new settings parse and fill documented defaults", () => {
  const reply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: { ...base },
  });
  assert.deepEqual(reply.settings, defaults);
});

test("a settings update only carries the keys provided, never defaults", () => {
  const update = AgentSettingsUpdateSchema.parse({ backgroundMode: false });
  assert.deepEqual(update, { backgroundMode: false });
  const core = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: { overlaySweeper: true },
  });
  assert.deepEqual(core.set, { overlaySweeper: true });
});

test("all extension settings round-trip through the request and reply schemas", () => {
  const all = {
    ...defaults,
    agentInFront: true,
    hideAgentCursor: true,
    recordAgentTabs: true,
    humanLikeInput: true,
    passwordManagerAutofill: true,
    webAuthenticationProxy: true,
    permissionMode: "read-only",
    tabMode: "ungrouped",
    backgroundMode: false,
    handoffMode: "focus",
    handoffNotifications: false,
    overlaySweeper: false,
    implicitFeedGuard: true,
    adBlock: false,
    notificationEvents: true,
    idleTabMinutes: 30,
    parkIdleMinutes: 5,
    privateNetwork: true,
    privateNetworkPorts: [3000, 8080],
  };
  const core = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: all,
  });
  assert.deepEqual(core.set, all);
  const nativeRequest = NativeSettingsRequestSchema.parse({
    kind: "native.settings",
    requestId: randomUUID(),
    set: all,
  });
  assert.deepEqual(nativeRequest.set, all);
  const parsed = AgentSettingsSchema.parse(all);
  assert.deepEqual(parsed, all);
  const reply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: all,
  });
  assert.deepEqual(reply.settings, all);
});

test("daemon settings round-trip and validate their bounds", () => {
  const core = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    daemon: {
      carryoverPolicy: "allow",
      carryoverExcludeSites: ["bank.example", "*.payments.example"],
      domainPaceMs: 0,
    },
  });
  assert.deepEqual(core.daemon, {
    carryoverPolicy: "allow",
    carryoverExcludeSites: ["bank.example", "*.payments.example"],
    domainPaceMs: 0,
  });
  const result = CoreSettingsResultSchema.parse({
    kind: "core.settings.result",
    requestId: randomUUID(),
    browsers: [defaults],
    daemon: { carryoverPolicy: "off", carryoverExcludeSites: [], domainPaceMs: 10_000 },
  });
  assert.equal(result.daemon.carryoverPolicy, "off");
  assert.equal(result.daemon.domainPaceMs, 10_000);
  assert.equal(DaemonSettingsSchema.parse({}).domainPaceMs, 250);
});

test("invalid setting values are rejected by the schemas", () => {
  const update = (set) =>
    CoreSettingsRequestSchema.safeParse({
      kind: "core.settings",
      requestId: randomUUID(),
      set,
    }).success;
  const daemon = (value) =>
    CoreSettingsRequestSchema.safeParse({
      kind: "core.settings",
      requestId: randomUUID(),
      daemon: value,
    }).success;
  assert.equal(update({ permissionMode: "admin" }), false);
  assert.equal(update({ tabMode: "sideways" }), false);
  assert.equal(update({ idleTabMinutes: 7 }), false);
  assert.equal(update({ parkIdleMinutes: 6 }), false);
  assert.equal(update({ privateNetworkPorts: [0] }), false);
  assert.equal(update({ privateNetworkPorts: [70_000] }), false);
  assert.equal(update({ privateNetworkPorts: [1.5] }), false);
  assert.equal(update({ backgroundMode: "yes" }), false);
  assert.equal(update({ handoffMode: "always" }), false);
  assert.equal(update({ handoffNotifications: "yes" }), false);
  assert.equal(daemon({ carryoverPolicy: "always" }), false);
  assert.equal(daemon({ domainPaceMs: -1 }), false);
  assert.equal(daemon({ domainPaceMs: 10_001 }), false);
  assert.equal(daemon({ domainPaceMs: 1.5 }), false);
  assert.equal(daemon({ carryoverExcludeSites: ["bad host"] }), false);
  assert.equal(daemon({ carryoverExcludeSites: ["*"] }), false);
});

test("the settings schema stays strict about unknown keys and security boundaries", () => {
  for (const key of [
    "noSuchSetting",
    "remoteToken",
    "remoteBind",
    "signingKey",
    "trustedProxies",
    "GRAFT_TRUSTED_PROXIES",
    "allowedHosts",
    "GRAFT_ALLOWED_HOSTS",
    "vaultCli",
    "GRAFT_VAULT_CLI",
    "grantPrincipal",
    "GRAFT_GRANT_PRINCIPAL",
    "confirmationDefaultAction",
    "blockedSites",
    "companionExtensions",
  ]) {
    const parsed = CoreSettingsRequestSchema.safeParse({
      kind: "core.settings",
      requestId: randomUUID(),
      set: { [key]: true },
    });
    assert.equal(parsed.success, false, `${key} must not be a settings key`);
  }
});

test("dead agentTabView is stripped from legacy requests/replies and absent from replies", () => {
  const legacyRequest = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: { agentTabView: "split", humanLikeInput: true },
  });
  assert.deepEqual(legacyRequest.set, { humanLikeInput: true });
  assert.equal("agentTabView" in legacyRequest.set, false);

  const legacyReply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: { ...base, agentTabView: "thumbnails" },
  });
  assert.equal("agentTabView" in legacyReply.settings, false);
  assert.equal("agentTabView" in AgentSettingsSchema.parse(defaults), false);
});
