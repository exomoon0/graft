import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgentSettingsSchema,
  CoreSettingsRequestSchema,
  DaemonSettingsSchema,
  NativeSettingsReplySchema,
  NativeSettingsRequestSchema,
} from "@graft/protocol";
import { settingsCommand, settingsHelp, settingsUsage } from "../dist/settings.js";

const DEFAULTS = {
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
const DAEMON_DEFAULTS = {
  carryoverPolicy: "ask",
  carryoverExcludeSites: [],
  domainPaceMs: 250,
};

function fakeGraft() {
  let extension = {};
  let daemon = { ...DAEMON_DEFAULTS };
  const calls = [];
  const client = {
    calls,
    async settingsResult(set, daemonSet) {
      const request = CoreSettingsRequestSchema.parse({
        kind: "core.settings",
        requestId: randomUUID(),
        ...(set ? { set } : {}),
        ...(daemonSet ? { daemon: daemonSet } : {}),
      });
      calls.push({ set: request.set, daemon: request.daemon });
      if (request.set) {
        NativeSettingsRequestSchema.parse({
          kind: "native.settings",
          requestId: randomUUID(),
          set: request.set,
        });
        Object.assign(extension, request.set);
      }
      if (request.daemon) Object.assign(daemon, request.daemon);
      const reply = NativeSettingsReplySchema.parse({
        kind: "native.settings.result",
        requestId: randomUUID(),
        settings: extension,
      });
      return {
        browsers: [reply.settings],
        daemon: DaemonSettingsSchema.parse(daemon),
      };
    },
  };
  return { client, calls };
}

async function printed(run) {
  const chunks = [];
  const errors = [];
  const original = process.stdout.write.bind(process.stdout);
  const originalError = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    errors.push(String(chunk));
    return true;
  };
  try {
    const code = await run();
    return { code, stdout: chunks.join(""), stderr: errors.join("") };
  } finally {
    process.stdout.write = original;
    process.stderr.write = originalError;
  }
}

async function getSettings(client, options) {
  const result = await printed(() => settingsCommand(client, ["get"], options));
  assert.equal(result.code, 0, result.stderr);
  return { ...result, json: JSON.parse(result.stdout) };
}

test("graft settings can turn human-like input on for a stealth run", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ humanLikeInput: set?.humanLikeInput === true }];
    },
  };
  const result = await printed(() => settingsCommand(client, ["set", "humanLikeInput=true"]));
  assert.equal(result.code, 0);
  assert.deepEqual(seen, [{ humanLikeInput: true }]);
});

test("every supported setting group round-trips through get and set", async () => {
  const { client, calls } = fakeGraft();
  const pairs = [
    "permissionMode=full-access",
    "carryoverPolicy=allow",
    "carryoverExcludeSites=*.bank.example,https://payments.example/x,1password.com",
    "privateNetwork=true",
    "privateNetworkPorts=3000,8080,3000",
    "backgroundMode=false",
    "handoffMode=focus",
    "handoffNotifications=false",
    "tabMode=ungrouped",
    "idleTabMinutes=30",
    "parkIdleMinutes=5",
    "overlaySweeper=true",
    "implicitFeedGuard=true",
    "adBlock=false",
    "notificationEvents=true",
    "domainPaceMs=750",
    "agentInFront=true",
    "hideAgentCursor=true",
    "recordAgentTabs=true",
    "humanLikeInput=true",
    "passwordManagerAutofill=true",
    "webAuthenticationProxy=true",
  ];
  const setResult = await printed(() => settingsCommand(client, ["set", ...pairs]));
  assert.equal(setResult.code, 0, setResult.stderr);
  const set = JSON.parse(setResult.stdout);
  assert.deepEqual(set, {
    agentInFront: true,
    hideAgentCursor: true,
    recordAgentTabs: true,
    humanLikeInput: true,
    passwordManagerAutofill: true,
    webAuthenticationProxy: true,
    permissionMode: "full-access",
    tabMode: "ungrouped",
    backgroundMode: false,
    handoffMode: "focus",
    handoffNotifications: false,
    overlaySweeper: true,
    implicitFeedGuard: true,
    adBlock: false,
    notificationEvents: true,
    idleTabMinutes: 30,
    parkIdleMinutes: 5,
    privateNetwork: true,
    privateNetworkPorts: [3000, 8080],
    carryoverPolicy: "allow",
    carryoverExcludeSites: ["bank.example", "payments.example", "1password.com"],
    domainPaceMs: 750,
  });
  const sent = calls.at(-1);
  assert.equal("domainPaceMs" in sent.set, false, "daemon settings stay out of extension set");
  assert.equal("carryoverPolicy" in sent.set, false);
  assert.equal("tabMode" in sent.daemon, false, "extension settings stay out of daemon set");
  assert.deepEqual(sent.daemon, {
    carryoverPolicy: "allow",
    carryoverExcludeSites: ["bank.example", "payments.example", "1password.com"],
    domainPaceMs: 750,
  });
  const got = await getSettings(client);
  assert.deepEqual(got.json, set);
});

test("untouched settings report every documented default", async () => {
  const { client } = fakeGraft();
  const got = await getSettings(client);
  assert.deepEqual(got.json, { ...DEFAULTS, ...DAEMON_DEFAULTS });
});

test("permissionMode accepts read-only, guard and full-access", async () => {
  const { client } = fakeGraft();
  for (const mode of ["read-only", "guard", "full-access"]) {
    const result = await printed(() => settingsCommand(client, ["set", `permissionMode=${mode}`]));
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).permissionMode, mode);
  }
});

test("tabMode accepts ungrouped and the existing three modes", async () => {
  const { client } = fakeGraft();
  for (const mode of ["shared-group", "per-agent-group", "separate-window", "ungrouped"]) {
    const result = await printed(() => settingsCommand(client, ["set", `tabMode=${mode}`]));
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).tabMode, mode);
  }
});

test("graft settings leaves human-like input off when set false", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ humanLikeInput: false }];
    },
  };
  const result = await printed(() => settingsCommand(client, ["set", "humanLikeInput=false"]));
  assert.equal(result.code, 0);
  assert.deepEqual(seen, [{ humanLikeInput: false }]);
});

test("an older client without settingsResult still works and prints one browser", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ ...DEFAULTS, humanLikeInput: set?.humanLikeInput === true }];
    },
  };
  const result = await printed(() => settingsCommand(client, ["set", "humanLikeInput=true"]));
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).humanLikeInput, true);
  assert.deepEqual(seen, [{ humanLikeInput: true }]);
});

test("invalid values for each setting group are rejected before contacting the daemon", async () => {
  const { client, calls } = fakeGraft();
  const invalid = [
    "agentInFront=yes",
    "backgroundMode=1",
    "handoffMode=always",
    "handoffNotifications=maybe",
    "permissionMode=admin",
    "carryoverPolicy=always",
    "carryoverExcludeSites=bad host",
    "privateNetwork=maybe",
    "privateNetworkPorts=0",
    "privateNetworkPorts=70000",
    "privateNetworkPorts=abc",
    "tabMode=sideways",
    "idleTabMinutes=7",
    "parkIdleMinutes=6",
    "overlaySweeper=no",
    "implicitFeedGuard=2",
    "notificationEvents=nope",
    "domainPaceMs=-1",
    "domainPaceMs=10001",
    "domainPaceMs=1.5",
    "domainPaceMs=abc",
    "noSuchSetting=true",
  ];
  for (const pair of invalid) {
    await assert.rejects(settingsCommand(client, ["set", pair]), Error, pair);
  }
  assert.equal(calls.length, 0, "nothing was sent to the daemon");
});

test("dead agentTabView is rejected with migration guidance, never silently kept", async () => {
  const { client, calls } = fakeGraft();
  for (const mode of ["auto", "split", "thumbnails"]) {
    await assert.rejects(settingsCommand(client, ["set", `agentTabView=${mode}`]), (error) => {
      assert.match(error.message, /agentTabView was removed/);
      assert.match(error.message, /tabMode/);
      return true;
    });
  }
  assert.equal(calls.length, 0);
});

test("security and operator trust boundaries are not settable through graft settings", async () => {
  const { client, calls } = fakeGraft();
  const forbidden = [
    "remoteBind=true",
    "remoteToken=secret",
    "signingKey=abc",
    "trustedProxies=127.0.0.1",
    "GRAFT_TRUSTED_PROXIES=127.0.0.1",
    "allowedHosts=example.com",
    "GRAFT_ALLOWED_HOSTS=example.com",
    "GRAFT_VAULT_CLI=op",
    "vaultCli=op",
    "GRAFT_GRANT_PRINCIPAL=owner",
    "grantPrincipal=owner",
    "confirmationDefaultAction=allow",
    "blockedSites=example.com",
    "companionExtensions=evil",
  ];
  for (const pair of forbidden) {
    await assert.rejects(settingsCommand(client, ["set", pair]), Error, pair);
  }
  assert.equal(calls.length, 0);
  for (const pair of forbidden) {
    const key = pair.slice(0, pair.indexOf("="));
    assert.equal(settingsHelp.includes(key), false, `help must not document ${key}`);
  }
});

test("human output prints readable lines while JSON remains the default", async () => {
  const { client } = fakeGraft();
  const result = await printed(() => settingsCommand(client, ["get"], { human: true }));
  assert.equal(result.code, 0);
  assert.match(result.stdout, /permissionMode: guard/);
  assert.match(result.stdout, /tabMode: shared-group/);
  assert.match(result.stdout, /domainPaceMs: 250/);
  assert.match(result.stdout, /privateNetworkPorts: \[3000,5173,8080\]/);
  const json = await getSettings(client);
  assert.equal(json.json.permissionMode, "guard");
});

test("daemon settings still work with no connected Chrome", async () => {
  const client = {
    settingsResult: async (set, daemon) => {
      const request = CoreSettingsRequestSchema.parse({
        kind: "core.settings",
        requestId: randomUUID(),
        ...(set ? { set } : {}),
        ...(daemon ? { daemon } : {}),
      });
      assert.equal(request.set, undefined);
      return { browsers: [], daemon: { ...DAEMON_DEFAULTS, ...(request.daemon ?? {}) } };
    },
  };
  const result = await printed(() => settingsCommand(client, ["set", "domainPaceMs=500"]));
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).domainPaceMs, 500);
  assert.match(result.stderr, /No connected Chrome/);
});

test("help and usage document every supported setting and no removed one", () => {
  const keys = [
    "permissionMode",
    "carryoverPolicy",
    "carryoverExcludeSites",
    "privateNetwork",
    "privateNetworkPorts",
    "backgroundMode",
    "handoffMode",
    "handoffNotifications",
    "tabMode",
    "idleTabMinutes",
    "parkIdleMinutes",
    "overlaySweeper",
    "implicitFeedGuard",
    "notificationEvents",
    "domainPaceMs",
    "agentInFront",
    "hideAgentCursor",
    "recordAgentTabs",
    "humanLikeInput",
    "passwordManagerAutofill",
    "webAuthenticationProxy",
  ];
  for (const key of keys) {
    assert.ok(settingsHelp.includes(`${key}=`), `help documents ${key}=`);
    assert.ok(settingsUsage.includes(`${key}=`), `usage documents ${key}=`);
  }
  assert.match(settingsHelp, /ungrouped/);
  assert.match(settingsHelp, /--human/);
  assert.equal(settingsHelp.includes("agentTabView"), false);
  const helpPath = fileURLToPath(new URL("../dist/help.json", import.meta.url));
  if (existsSync(helpPath)) {
    const help = JSON.parse(readFileSync(helpPath, "utf8"));
    assert.ok(help.commands.settings.includes("permissionMode=read-only|guard|full-access"));
    assert.ok(help.commands.settings.includes("domainPaceMs=0..10000"));
    assert.equal(help.commands.settings.includes("agentTabView"), false);
  }
});

test("valid tabMode schema stays strict about invalid values and defaults", () => {
  const valid = { ...DEFAULTS };
  assert.equal(AgentSettingsSchema.safeParse(valid).success, true);
  assert.equal(AgentSettingsSchema.safeParse({ ...valid, tabMode: "sideways" }).success, false);
  assert.equal(AgentSettingsSchema.parse(valid).tabMode, "shared-group");
});
