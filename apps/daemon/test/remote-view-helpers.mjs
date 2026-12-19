// Shared fixtures for the remote-view tests: a fake CDP channel, fake viewer socket, tab
// inventory, config, hub factory, and small HTTP/WebSocket helpers. No real browser needed.
import { RemoteViewHub } from "../dist/remote-view-hub.js";
import { resolveRemoteViewConfig } from "../dist/remote-view-config.js";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";

export const CLIENT = "11111111-1111-4111-8111-111111111111";
export const RUN = "22222222-2222-4222-8222-222222222222";
export const INCARNATION = "33333333-3333-4333-8333-333333333333";
export const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
export const targetKey = (tabId) => `${CLIENT}/${RUN}/${tabId}/${INCARNATION}`;
export const wait = (ms = 0) => new Promise((done) => setTimeout(done, ms));

export function fakeChannel() {
  const listeners = new Set();
  const commands = [];
  const sent = [];
  const handlers = new Map();
  return {
    commands,
    sent,
    handlers,
    bind: (t) => sent.push(["bind", t.tabId]),
    release: (t) => sent.push(["release", t.tabId]),
    command: async (t, method, params) => {
      commands.push([method, params, t.tabId]);
      const handler = handlers.get(method);
      return handler ? handler(params, t) : {};
    },
    fire: (t, method, params) => commands.push([method, params, t.tabId]),
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
    emit: (clientId, tabId, method, params, sessionId) => {
      for (const handler of listeners) handler(clientId, tabId, method, params, sessionId);
    },
  };
}

export function fakeViewer() {
  const messages = [];
  const state = { open: true, buffered: 0, closed: null };
  return {
    messages,
    state,
    send(text) {
      if (!state.open) return false;
      messages.push(JSON.parse(text));
      return true;
    },
    close(code, reason) {
      state.closed = { code, reason };
      state.open = false;
    },
    bufferedAmount: () => state.buffered,
    isOpen: () => state.open,
  };
}

export function makeTabs() {
  return [
    { tabId: 11, title: "Mail", url: "https://mail.example/inbox", active: true, browser: CLIENT },
    { tabId: 12, title: "Docs", url: "https://docs.example/", active: false, browser: CLIENT },
  ];
}

export function makeConfig(overrides = {}) {
  const resolved = resolveRemoteViewConfig({
    GRAFT_REMOTE_VIEW_TOKEN: "primary-bearer-secret-0123456789",
    GRAFT_REMOTE_VIEW_READ_TOKEN: "readonly-bearer-secret-0123456789",
    GRAFT_REMOTE_VIEW_SIGNING_KEY: "test-signing-secret-0123456789",
  }).config;
  return {
    ...resolved,
    idleTimeoutMs: 5_000,
    sessionTtlMs: 60_000,
    idleSweepMs: 60_000,
    ticketTtlMs: 30_000,
    drainMs: 0,
    ...overrides,
  };
}

export function makeHub(overrides = {}) {
  const cdp = overrides.cdp ?? fakeChannel();
  const gate = overrides.gate ?? new HandoffPauseGate();
  const logs = [];
  const tabs = overrides.tabs ?? makeTabs();
  let now = overrides.now ?? 1_000_000;
  const clock = { now: () => now, advance: (ms) => (now += ms) };
  const drainCalls = [];
  const resolveTarget =
    overrides.resolveTarget ??
    (async (tabId) => ({
      target: target(tabId),
      chatId: "chat-1",
      title: tabs.find((tab) => tab.tabId === tabId)?.title ?? "",
    }));
  const hub = new RemoteViewHub({
    cdp,
    gate,
    config: overrides.config ?? makeConfig(),
    resolveTarget,
    listTabs: (browser) =>
      tabs.filter((tab) => !browser || tab.browser === browser || tab.browser.startsWith(browser)),
    ...(overrides.leaseStore ? { leaseStore: overrides.leaseStore } : {}),
    ...(overrides.observe ? { observe: overrides.observe } : {}),
    ...(overrides.onAuthHandback ? { onAuthHandback: overrides.onAuthHandback } : {}),
    drain: async (key, timeoutMs) => {
      drainCalls.push([key, timeoutMs]);
      if (overrides.drain) await overrides.drain(key, timeoutMs);
    },
    now: clock.now,
    log: (line) => logs.push(line),
  });
  return { hub, cdp, gate, logs, clock, tabs, drainCalls };
}
