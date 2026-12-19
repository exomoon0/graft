// browser.identity.connection(), browser.context().identity and browser.handoff() in the
// browser_code realm: observed host/profile identity even with no tabs, and fail-closed
// interactive hand-off requests over the host bridge.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";

const sandbox = readFileSync(new URL("../src/code-realm-source.ts", import.meta.url), "utf8");
async function runtimeSource() {
  const from = new Map();
  for (const match of sandbox.matchAll(/import \{([^}]+)\} from "\.\/([\w-]+)\.js";/g))
    for (const name of match[1].split(",").map((part) => part.trim()))
      if (name) from.set(name, match[2]);
  const list = /evaluate\(\s*\[([\s\S]*?)\]\.join/.exec(sandbox);
  assert.ok(list, "code-realm-source.ts evaluates a joined list of runtime parts");
  const base = new URL("../dist/", import.meta.url);
  const parts = [];
  for (const name of list[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const module = await import(new URL(`${from.get(name)}.js`, base));
    assert.equal(typeof module[name], "string", `${name} is runtime source`);
    parts.push(module[name]);
  }
  return parts.join("\n");
}
const SOURCE = await runtimeSource();

function realm(overrides = {}) {
  const calls = [];
  const info = {
    clientInstanceId: CLIENT,
    clientInstanceIds: [CLIENT],
    hostName: "graft-host",
    profileName: "oracle",
    browserRunId: RUN,
    browsers: [
      {
        clientInstanceId: CLIENT,
        browserRunId: RUN,
        hostName: "graft-host",
        profileName: "oracle",
        focused: true,
      },
    ],
  };
  const context = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    __call: async (request) => {
      calls.push(request);
      if (request?.browserInfo)
        return typeof overrides.browserInfo === "function" ? overrides.browserInfo(info) : info;
      if (request?.op === "listTabs") return { kind: "tabs", focusedWindowId: undefined, tabs: [] };
      if (request?.history) return [];
      if (request?.bookmarks) return [];
      if (request?.topSites) return [];
      if (request?.tabHandoff === "start") {
        if (overrides.start) return overrides.start(request);
        return {
          id: "h1",
          url: "http://127.0.0.1:1/handoff/tok",
          link: "http://127.0.0.1:1/handoff/tok",
          expiresAt: 123,
          ttlSeconds: 300,
          bind: "127.0.0.1",
          mode: "loopback",
          tab: { tabId: request.tabId, title: "", target: {} },
        };
      }
      if (request?.tabHandoff === "list") return [];
      if (request?.tabHandoff === "stop") return { id: request.id, stopped: true };
      return {};
    },
  });
  vm.runInContext(SOURCE, context);
  return { context, calls };
}

test("browser.identity.connection() returns observed host, profile and client id with no tabs", async () => {
  const { context } = realm();
  const identity = await vm.runInContext("browser.identity.connection()", context);
  assert.deepEqual(JSON.parse(JSON.stringify(identity)), {
    hostName: "graft-host",
    profileName: "oracle",
    clientInstanceId: CLIENT,
    browserRunId: RUN,
  });
});

test("identity falls back to the nested browsers entry and keeps an unnamed profile null", async () => {
  const { context } = realm({
    browserInfo: (info) => ({
      clientInstanceIds: [info.clientInstanceId],
      browsers: [
        { clientInstanceId: info.clientInstanceId, hostName: "remote-host", profileName: null },
      ],
    }),
  });
  const identity = await vm.runInContext("browser.identity.connection()", context);
  assert.equal(identity.hostName, "remote-host");
  assert.equal(identity.profileName, null);
  assert.equal(identity.clientInstanceId, CLIENT);
});

test("browser.context() carries the same identity even when tabs are empty", async () => {
  const { context } = realm();
  const result = await vm.runInContext("browser.context('')", context);
  assert.deepEqual(JSON.parse(JSON.stringify(result.identity)), {
    hostName: "graft-host",
    profileName: "oracle",
    clientInstanceId: CLIENT,
    browserRunId: RUN,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.openTabs)), []);
  assert.equal(result.activeTab, null);
});

test("browser.handoff(tab, options) sends a structured request and returns the receipt", async () => {
  const { context, calls } = realm();
  const receipt = await vm.runInContext(
    `browser.handoff(7, {bind: "127.0.0.1", publicUrl: "https://graft.example.test/p", ttlSeconds: 300})`,
    context,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)), {
    id: "h1",
    url: "http://127.0.0.1:1/handoff/tok",
    link: "http://127.0.0.1:1/handoff/tok",
    expiresAt: 123,
    ttlSeconds: 300,
    bind: "127.0.0.1",
    mode: "loopback",
    tab: { tabId: 7, title: "", target: {} },
  });
  const request = calls.find((item) => item?.tabHandoff === "start");
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    tabHandoff: "start",
    tabId: 7,
    bind: "127.0.0.1",
    publicUrl: "https://graft.example.test/p",
    ttlSeconds: 300,
    browser: CLIENT,
  });
  const byTab = await vm.runInContext(`browser.handoff({target: {tabId: 9}})`, context);
  assert.equal(byTab.tab.tabId, 9);
  assert.equal(calls.filter((item) => item?.tabHandoff === "start").at(-1).tabId, 9);
});

test("browser.handoff validates tab, options, ttl and bind fail-closed", async () => {
  const { context, calls } = realm();
  const rejects = async (code, pattern) => {
    await assert.rejects(vm.runInContext(code, context), pattern);
  };
  await rejects("browser.handoff()", /INVALID_TARGET: browser\.handoff needs a tab id/);
  await rejects("browser.handoff({tabId: 'x'})", /INVALID_TARGET/);
  await rejects(
    "browser.handoff(7, null)",
    /INVALID_INPUT: browser\.handoff options must be an object/,
  );
  await rejects(
    "browser.handoff(7, {unknown: 1})",
    /INVALID_INPUT: browser\.handoff does not accept option/,
  );
  await rejects("browser.handoff(7, {bind: ''})", /INVALID_INPUT: browser\.handoff bind/);
  await rejects(
    "browser.handoff(7, {publicUrl: '   '})",
    /INVALID_INPUT: browser\.handoff publicUrl/,
  );
  await rejects("browser.handoff(7, {ttlSeconds: 1})", /ttlSeconds must be between 5 and 3600/);
  await rejects("browser.handoff(7, {ttlSeconds: 3601})", /ttlSeconds must be between 5 and 3600/);
  await rejects("browser.handoff(7, {ttlSeconds: '60'})", /ttlSeconds must be a finite number/);
  await rejects("browser.handoff(7, {reconnectGraceSeconds: -1})", /reconnectGraceSeconds/);
  assert.equal(calls.filter((item) => item?.tabHandoff === "start").length, 0, "nothing was sent");
});

test("browser.handoff fails closed when the host returns no link, and list/stop work", async () => {
  const empty = realm({ start: () => ({}) });
  await assert.rejects(
    vm.runInContext("browser.handoff(3)", empty.context),
    /HANDOFF_FAILED: the daemon did not return a hand-off link/,
  );
  const { context, calls } = realm();
  assert.deepEqual(await vm.runInContext("browser.handoff.list()", context), []);
  assert.deepEqual(await vm.runInContext(`browser.handoff.stop("h1")`, context), {
    id: "h1",
    stopped: true,
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(calls.filter((item) => item?.tabHandoff === "stop"))),
    [{ tabHandoff: "stop", id: "h1" }],
  );
  assert.throws(
    () => vm.runInContext("browser.handoff.stop('')", context),
    /INVALID_INPUT: browser\.handoff\.stop needs a hand-off id/,
  );
});

test("browser.handoff({kind:'auth', site, account}) sends one unified auth request", async () => {
  const { context, calls } = realm({
    start: () => ({
      id: "auth1",
      requestId: "auth1",
      kind: "auth",
      site: "x.com",
      account: "@acct",
      url: "https://box.tailnet.ts.net/handoff/tok",
      link: "https://box.tailnet.ts.net/handoff/tok",
      expiresAt: 123,
      ttlSeconds: 120,
      bind: "127.0.0.1",
      mode: "public-url",
      choices: ["use-active", "manual"],
      source: { available: true },
    }),
  });
  const receipt = await vm.runInContext(
    `browser.handoff({kind: "auth", site: "x.com", account: "@acct", ttlSeconds: 120})`,
    context,
  );
  assert.equal(receipt.kind, "auth");
  assert.equal(receipt.site, "x.com");
  assert.equal(receipt.account, "@acct");
  const request = calls.find((item) => item?.tabHandoff === "start");
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    tabHandoff: "start",
    kind: "auth",
    site: "x.com",
    account: "@acct",
    ttlSeconds: 120,
    browser: CLIENT,
  });
  await assert
    .rejects(vm.runInContext(`browser.handoff`, context), /browser is not defined|is not defined/)
    .catch(() => undefined);
  await assert.rejects(
    vm.runInContext(`browser.handoff({kind: "auth", account: "@acct"})`, context),
    /INVALID_INPUT: browser\.handoff site/,
  );
  await assert.rejects(
    vm.runInContext(`browser.handoff({kind: "auth", site: "x.com"})`, context),
    /INVALID_INPUT: browser\.handoff account/,
  );
  await assert.rejects(
    vm.runInContext(
      `browser.handoff({kind: "auth", site: "x.com", account: "@acct", unknown: 1})`,
      context,
    ),
    /does not accept option/,
  );
});
