// P0.6 end-to-end destination profile authorization: the receiver pins the exact profile named
// by the sender, a two-profile host never leaks work into eval, and the remote Core transport
// enforces the server-side allowlist on browser.run, tool.call, chat.pin, handoff and tab.receive.
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { openChatStore } from "@graft/store";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { startCoreTransport } from "../dist/core-transport.js";
import { resolveRemoteListenConfig } from "../dist/remote-bind.js";
import { handleCoreTabReceive } from "../dist/remote-tab-send.js";
import { profileAuthorizationError } from "../dist/remote-profile-auth.js";

function tempDir(t) {
  return mkdtemp(join(tmpdir(), "graft-profile-isolation-")).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function socket() {
  return {
    readyState: WebSocket.OPEN,
    sent: [],
    send(text) {
      this.sent.push(JSON.parse(text));
    },
  };
}

async function waitFor(predicate, label = "reply") {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function twoProfileBrowser() {
  const pinned = new Map();
  const runs = [];
  return {
    pinned,
    runs,
    browser: {
      connectedBrowsers: () => [
        { clientInstanceId: "work-id", urls: [] },
        { clientInstanceId: "eval-id", urls: [] },
      ],
      pinChat(chatId, clientInstanceId) {
        pinned.set(chatId, clientInstanceId);
      },
      browserForChat(chatId) {
        return pinned.get(chatId);
      },
      async execute(chatId, _toolCallId, input) {
        const code = input?.codeCell?.code ?? "";
        const urls = JSON.parse(/const urls = (\[.*?\]);\n/s.exec(code)?.[1] ?? "[]");
        runs.push({ browser: pinned.get(chatId) ?? "unpinned", urls });
        return JSON.stringify({ value: { opened: urls, errors: [] } });
      },
    },
  };
}

function receiveRequest(profile, overrides = {}) {
  return {
    kind: "core.tab.receive",
    requestId: randomUUID(),
    from: "laptop",
    ...(profile !== undefined ? { profile } : {}),
    tabs: [{ url: "https://www.example.com/login", title: "Sign in" }],
    sites: [],
    ...overrides,
  };
}

async function sendReceive(browser, dir, body, allowedProfiles) {
  const ws = socket();
  const handled = handleCoreTabReceive(ws, body, browser, dir, undefined, allowedProfiles);
  if (handled) await waitFor(() => ws.sent.length > 0);
  return ws.sent[0];
}

test("two connected profiles stay isolated: the receiver pins and opens only in the named profile", async (t) => {
  const dir = await tempDir(t);
  await writeFile(
    join(dir, "browser-names.json"),
    JSON.stringify({ "work-id": "work", "eval-id": "eval" }),
    { mode: 0o600 },
  );
  const fx = twoProfileBrowser();
  const work = await sendReceive(fx.browser, dir, receiveRequest("work"), ["work", "eval"]);
  assert.equal(work.ok, true);
  assert.equal(work.profile, "work");
  assert.equal(fx.runs.length, 1);
  assert.equal(fx.runs[0].browser, "work-id");
  assert.equal(fx.runs[0].urls[0], "https://www.example.com/login");

  const evalRun = await sendReceive(fx.browser, dir, receiveRequest("eval"), ["work", "eval"]);
  assert.equal(evalRun.ok, true);
  assert.equal(evalRun.profile, "eval");
  assert.equal(fx.runs.at(-1).browser, "eval-id");

  const denied = await sendReceive(fx.browser, dir, receiveRequest("eval"), ["work"]);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /REMOTE_PROFILE_DENIED/);
  assert.equal(fx.runs.length, 2, "a denied profile never reaches browser_code");

  const required = await sendReceive(fx.browser, dir, receiveRequest(undefined), ["work"]);
  assert.equal(required.ok, false);
  assert.match(required.error, /REMOTE_PROFILE_REQUIRED/);
  assert.equal(fx.runs.length, 2);

  const conflict = await sendReceive(
    fx.browser,
    dir,
    receiveRequest("eval", { requestId: work.requestId }),
    ["work", "eval"],
  );
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /REQUEST_ID_CONFLICT/);
  assert.equal(fx.runs.length, 2, "a request id bound to one profile never executes in another");

  const offline = await sendReceive(fx.browser, dir, receiveRequest("missing"), ["missing"]);
  assert.equal(offline.ok, false);
  assert.match(offline.error, /PROFILE_UNAVAILABLE/);
  assert.equal(fx.runs.length, 2);
});

test("server-side profile allowlist helper matches names/ids and fails closed", () => {
  assert.equal(profileAuthorizationError(["work"], "work"), undefined);
  assert.equal(profileAuthorizationError(["work-id"], "work-id"), undefined);
  assert.match(profileAuthorizationError(["work"], "eval"), /REMOTE_PROFILE_DENIED/);
  assert.match(profileAuthorizationError(["work", "eval"], undefined), /REMOTE_PROFILE_REQUIRED/);
  assert.equal(profileAuthorizationError(undefined, undefined), undefined);
});

test("remote listen config accepts server-side profiles from flags and env and rejects bad lists", async (t) => {
  const dataDir = await tempDir(t);
  const envConfig = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "127.0.0.1" },
    { dataDir, env: { GRAFT_REMOTE_PROFILES: "work,eval,work" } },
  );
  assert.deepEqual(envConfig.profiles, ["work", "eval"]);
  const flagConfig = await resolveRemoteListenConfig(
    { listenTailnet: false, listenHost: "127.0.0.1", remoteProfiles: "work" },
    { dataDir, env: { GRAFT_REMOTE_PROFILES: "eval" } },
  );
  assert.deepEqual(flagConfig.profiles, ["work"]);
  await assert.rejects(
    () =>
      resolveRemoteListenConfig(
        { listenTailnet: false, listenHost: "127.0.0.1" },
        { dataDir, env: { GRAFT_REMOTE_PROFILES: "work,,eval" } },
      ),
    /1-80 printable/,
  );
});

async function startRemoteTransport(directory, profiles) {
  const previousHome = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = join(directory, "browserkit");
  const store = openChatStore(directory);
  const browser = new BrowserControlService();
  let transport;
  try {
    transport = await startCoreTransport(directory, { browserControl: browser, store }, undefined, {
      remote: {
        host: "127.0.0.1",
        port: 0,
        token: "profile-device-token",
        tokenSource: "flag",
        ...(profiles ? { profiles } : {}),
      },
    });
  } catch (error) {
    store.close();
    throw error;
  }
  return {
    transport,
    close: async () => {
      await transport.close().catch(() => undefined);
      store.close();
      if (previousHome === undefined) delete process.env.BROWSERKIT_HOME;
      else process.env.BROWSERKIT_HOME = previousHome;
    },
  };
}

async function openRemote(endpoint, token) {
  const socket = new WebSocket(endpoint, { headers: { authorization: `Bearer ${token}` } });
  const messages = [];
  socket.on("message", (raw) => messages.push(JSON.parse(String(raw))));
  await once(socket, "open");
  await waitFor(() => messages.some((message) => message.kind === "core.invite"));
  const invite = messages.find((message) => message.kind === "core.invite").token;
  socket.send(
    JSON.stringify({
      kind: "core.hello",
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      clientId: randomUUID(),
      surface: "cli",
      token: invite,
    }),
  );
  await waitFor(() => messages.some((message) => message.kind === "core.ready"));
  return { socket, messages };
}

async function request(messages, socket, body, replyKind) {
  const requestId = randomUUID();
  socket.send(JSON.stringify({ ...body, requestId }));
  await waitFor(() =>
    messages.some((message) => message.requestId === requestId && message.kind === replyKind),
  );
  return messages.find((message) => message.requestId === requestId && message.kind === replyKind);
}

test("remote Core transport enforces profile authorization across browser, tool, pin and tab paths", async (t) => {
  const dir = await tempDir(t);
  const running = await startRemoteTransport(dir, ["work"]);
  t.after(() => running.close());
  const endpoint = running.transport.remote.endpoint;
  const { socket, messages } = await openRemote(endpoint, "profile-device-token");
  t.after(() => socket.terminate());

  const deniedBrowser = await request(
    messages,
    socket,
    { kind: "core.browser.run", code: "return 1", session: "sdk", browser: "eval" },
    "core.browser.result",
  );
  assert.match(deniedBrowser.error, /REMOTE_PROFILE_DENIED/);

  const deniedTool = await request(
    messages,
    socket,
    {
      kind: "core.tool.call",
      tool: "browser_code",
      session: "mcp",
      arguments: { code: "return 1" },
      browser: "eval",
    },
    "core.tool.result",
  );
  assert.equal(deniedTool.isError, true);
  assert.match(deniedTool.error, /REMOTE_PROFILE_DENIED/);

  const deniedPin = await request(
    messages,
    socket,
    { kind: "core.chat.pin", chatId: randomUUID(), browser: "eval" },
    "core.chat.pinned",
  );
  assert.equal(deniedPin.ok, false);
  assert.match(deniedPin.error, /REMOTE_PROFILE_DENIED/);

  const deniedHandoff = await request(
    messages,
    socket,
    { kind: "core.handoff", handoff: "start", tabId: 1, browser: "eval" },
    "core.handoff.result",
  );
  assert.match(deniedHandoff.error, /REMOTE_PROFILE_DENIED/);

  const deniedTab = await request(
    messages,
    socket,
    receiveRequest("eval"),
    "core.tab.receive.result",
  );
  assert.equal(deniedTab.ok, false);
  assert.match(deniedTab.error, /REMOTE_PROFILE_DENIED/);

  const requiredTab = await request(
    messages,
    socket,
    receiveRequest(undefined),
    "core.tab.receive.result",
  );
  assert.equal(requiredTab.ok, false);
  assert.match(requiredTab.error, /REMOTE_PROFILE_REQUIRED/);

  // The single authorized profile is accepted (and filled in) on browser.run; no profile denial.
  const allowedBrowser = await request(
    messages,
    socket,
    { kind: "core.browser.run", code: "return 1", session: "sdk" },
    "core.browser.result",
  );
  assert.doesNotMatch(String(allowedBrowser.error ?? ""), /REMOTE_PROFILE_/);

  // The tab path accepts the authorized profile (offline profile fails closed inside the handler).
  const allowedTab = await request(
    messages,
    socket,
    receiveRequest("work"),
    "core.tab.receive.result",
  );
  assert.doesNotMatch(String(allowedTab.error ?? ""), /REMOTE_PROFILE_/);
});

test("a multi-profile remote requires an explicit profile on every guarded path", async (t) => {
  const dir = await tempDir(t);
  const running = await startRemoteTransport(dir, ["work", "eval"]);
  t.after(() => running.close());
  const endpoint = running.transport.remote.endpoint;
  const { socket, messages } = await openRemote(endpoint, "profile-device-token");
  t.after(() => socket.terminate());
  const missing = await request(
    messages,
    socket,
    { kind: "core.browser.run", code: "return 1", session: "sdk" },
    "core.browser.result",
  );
  assert.match(missing.error, /REMOTE_PROFILE_REQUIRED/);
  const allowed = await request(
    messages,
    socket,
    { kind: "core.browser.run", code: "return 1", session: "sdk", browser: "work" },
    "core.browser.result",
  );
  assert.doesNotMatch(String(allowed.error ?? ""), /REMOTE_PROFILE_/);
});
