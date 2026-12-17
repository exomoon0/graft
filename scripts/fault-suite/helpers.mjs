/* eslint-disable max-lines-per-function -- one independent fault-suite scenario/helper per function */
// Independent fault-suite helpers: an in-process fake CDP channel, a real loopback remote-view
// server plus HTTP/WS fixtures, and a TCP proxy that adds one-way latency and a bandwidth cap.
// No real Chrome is required; the remote-view server, HTTP guards, WebSocket route, lease store
// and framing envelope are the production modules from apps/daemon/dist.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startRemoteViewServer } from "../../apps/daemon/dist/remote-view-server.js";
import { resolveRemoteViewConfig } from "../../apps/daemon/dist/remote-view-config.js";
import { HandoffPauseGate } from "../../apps/daemon/dist/tab-handoff-state.js";

export const RUN = "22222222-2222-4222-8222-222222222222";
export const INCARNATION = "33333333-3333-4333-8333-333333333333";
export const PROFILE_A = "11111111-aaaa-4111-8111-111111111111";
export const PROFILE_B = "22222222-bbbb-4222-8222-222222222222";
export const TOKEN_A = "fault-suite-primary-token-0123456789";
export const TOKEN_B = "fault-suite-second-token-0123456789";
export const READ_TOKEN = "fault-suite-readonly-token-0123456789";
export const SIGNING_KEY = "fault-suite-signing-key-0123456789";

export const wait = (ms = 0) => delay(ms);

export function makeConfig(overrides = {}) {
  const base = resolveRemoteViewConfig({
    GRAFT_REMOTE_VIEW_TOKEN: TOKEN_A,
    GRAFT_REMOTE_VIEW_READ_TOKEN: READ_TOKEN,
    GRAFT_REMOTE_VIEW_SIGNING_KEY: SIGNING_KEY,
  }).config;
  return {
    ...base,
    bearerTokens: [
      { token: TOKEN_A, scopes: ["view", "control"], label: "controller-a" },
      { token: TOKEN_B, scopes: ["view", "control"], label: "controller-b" },
      { token: READ_TOKEN, scopes: ["view"], label: "read" },
    ],
    idleTimeoutMs: 5 * 60_000,
    sessionTtlMs: 15 * 60_000,
    idleSweepMs: 60_000,
    ticketTtlMs: 30_000,
    drainMs: 0,
    ...overrides,
  };
}

export function makeTabs() {
  return [
    {
      tabId: 11,
      title: "Sign in - Profile A",
      url: "https://a.example/login",
      active: true,
      browser: PROFILE_A,
    },
    {
      tabId: 12,
      title: "Docs - Profile A",
      url: "https://a.example/docs",
      active: false,
      browser: PROFILE_A,
    },
    {
      tabId: 21,
      title: "Sign in - Profile B",
      url: "https://b.example/login",
      active: true,
      browser: PROFILE_B,
    },
    {
      tabId: 99,
      title: "Shared id collision",
      url: "https://collision.example/",
      active: false,
      browser: PROFILE_A,
    },
    {
      tabId: 99,
      title: "Shared id collision B",
      url: "https://collision-b.example/",
      active: false,
      browser: PROFILE_B,
    },
  ];
}

export function makeTarget(tab) {
  return {
    clientInstanceId: tab.browser,
    browserRunId: RUN,
    tabId: tab.tabId,
    tabIncarnation: INCARNATION,
  };
}

export function targetKey(tab) {
  return `${tab.browser}/${RUN}/${tab.tabId}/${INCARNATION}`;
}

export function fakeChannel(options = {}) {
  const listeners = new Set();
  const commands = [];
  const sent = [];
  const state = { connected: true };
  return {
    commands,
    sent,
    state,
    bind: (target) => sent.push(["bind", target.clientInstanceId, target.tabId]),
    release: (target) => sent.push(["release", target.clientInstanceId, target.tabId]),
    command: async (target, method, params) => {
      commands.push({ kind: "command", target, method, params });
      if (options.onCommand) return options.onCommand(target, method, params);
      return {};
    },
    fire: (target, method, params) => {
      commands.push({ kind: "fire", target, method, params });
      if (options.onFire) options.onFire(target, method, params);
    },
    onEvent: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    connected: () => state.connected,
    emit: (clientId, tabId, method, params, sessionId) => {
      for (const handler of listeners) handler(clientId, tabId, method, params, sessionId);
    },
  };
}

export async function startFixture(options = {}) {
  const directory =
    options.directory ??
    (await mkdtemp(join(tmpdir(), "graft-fault-suite-"))).replace(/[\\/]$/, "");
  const ownsDirectory = !options.directory;
  const tabs = options.tabs ?? makeTabs();
  const cdp = options.cdp ?? fakeChannel();
  const gate = options.gate ?? new HandoffPauseGate();
  const logs = [];
  const drainCalls = [];
  const clock = {
    value: options.now ?? 1_000_000_000,
    now() {
      return this.value;
    },
    advance(ms) {
      this.value += ms;
    },
  };
  const resolveTarget =
    options.resolveTarget ??
    (async (tabId, browser) => {
      const matches = tabs.filter(
        (tab) =>
          tab.tabId === tabId &&
          (!browser || tab.browser === browser || tab.browser.startsWith(browser)),
      );
      if (!matches[0]) throw new Error(`TARGET_LOST: no tab ${tabId}`);
      return { target: makeTarget(matches[0]), chatId: "chat-1", title: matches[0].title };
    });
  const listTabs =
    options.listTabs ??
    ((browser) =>
      tabs.filter((tab) => !browser || tab.browser === browser || tab.browser.startsWith(browser)));
  const config = options.config ?? makeConfig();
  const server = await startRemoteViewServer({
    cdp,
    gate,
    config,
    resolveTarget,
    listTabs,
    directory,
    now: options.clockNow ?? (() => clock.now()),
    log: (line) => logs.push(line),
    ...(options.drain
      ? {
          drain: async (key, timeoutMs) => {
            drainCalls.push([key, timeoutMs]);
            await options.drain(key, timeoutMs);
          },
        }
      : {}),
  });
  return {
    directory,
    ownsDirectory,
    tabs,
    cdp,
    gate,
    logs,
    drainCalls,
    clock,
    config,
    server,
    async close({ keepDirectory = false } = {}) {
      await server.close();
      if (ownsDirectory && !keepDirectory)
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export async function getPage(origin) {
  const response = await fetch(`${origin}/remote-view`);
  const html = await response.text();
  const setCookies = response.headers.getSetCookie();
  let csrf = "";
  for (const line of setCookies) {
    const [pair] = line.split(";");
    if (pair?.startsWith("graft_rv_csrf=")) csrf = pair.slice("graft_rv_csrf=".length);
  }
  return { response, html, setCookies, csrf, cookie: `graft_rv_csrf=${csrf}` };
}

export function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export function cookieValue(setCookies, name) {
  for (const line of setCookies ?? []) {
    const [pair] = line.split(";");
    if (pair?.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return "";
}

export async function establishSession(server, bearer, input = {}, page = undefined) {
  const csrfPage = page ?? (await getPage(server.origin));
  const createdResponse = await postJson(`${server.origin}/remote-view/api/session`, input, {
    authorization: `Bearer ${bearer}`,
    cookie: csrfPage.cookie,
    "x-graft-csrf": csrfPage.csrf,
  });
  const created = await createdResponse.json();
  if (createdResponse.status !== 200)
    return { status: createdResponse.status, created, page: csrfPage };
  const exchangeResponse = await postJson(
    `${server.origin}/remote-view/api/exchange`,
    { ticket: created.ticket },
    { cookie: csrfPage.cookie, "x-graft-csrf": csrfPage.csrf },
  );
  const exchanged = await exchangeResponse.json();
  const sessionCookie = cookieValue(exchangeResponse.headers.getSetCookie(), "graft_rv_session");
  return {
    status: 200,
    page: csrfPage,
    created,
    exchanged,
    sessionCookie,
    cookie: `graft_rv_csrf=${csrfPage.csrf}; graft_rv_session=${sessionCookie}`,
  };
}

export async function openSocket(server, sessionCookie, options = {}) {
  const url = `${server.origin.replace(/^http/, "ws")}/remote-view/ws`;
  const socket = new WebSocket(url, {
    headers: { cookie: `graft_rv_session=${sessionCookie}` },
    ...options,
  });
  const messages = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { socket, messages };
}

export async function waitForMessage(messages, predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await wait(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function latestState(messages) {
  return [...messages].reverse().find((message) => message.type === "state");
}

export function fenced(state, seq, body) {
  return JSON.stringify({
    ...body,
    seq,
    epoch: state.epoch,
    targetGen: state.targetGen,
    viewportGen: state.viewportGen,
  });
}

export async function waitFor(predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Loopback TCP proxy with fixed one-way latency and a per-direction byte rate. Defaults model
 * a 100 ms RTT link (50 ms each way) with a 3 Mbps aggregate link split evenly across directions
 * (~187.5 KiB/s per direction).
 */
export async function startNetworkProxy(options = {}) {
  const oneWayMs = options.oneWayMs ?? 50;
  const bytesPerSecond = options.bytesPerSecond ?? 187_500;
  let targetPort = options.targetPort ?? 0;
  const sockets = new Set();
  const timers = new Set();
  const server = net.createServer((client) => {
    if (!targetPort) return client.destroy();
    const upstream = net.connect(targetPort, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    const pipe = (from, to) => {
      let nextAvailable = 0;
      from.on("data", (chunk) => {
        const now = Date.now();
        let cursor = Math.max(now + oneWayMs, nextAvailable);
        // Pace in small pieces so a single large screencast frame takes its real wire time
        // instead of being flushed all at once after the one-way delay.
        for (let offset = 0; offset < chunk.length; offset += 1460) {
          const piece = chunk.subarray(offset, Math.min(chunk.length, offset + 1460));
          const sendAt = cursor;
          cursor += (piece.length / bytesPerSecond) * 1000;
          const timer = setTimeout(
            () => {
              timers.delete(timer);
              if (!to.destroyed) to.write(piece);
            },
            Math.max(0, sendAt - now),
          );
          timers.add(timer);
        }
        nextAvailable = cursor;
      });
      from.on("close", () => to.destroy());
      from.on("error", () => to.destroy());
    };
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    setTarget(port) {
      targetPort = port;
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
