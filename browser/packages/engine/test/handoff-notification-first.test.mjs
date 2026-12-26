// Notification-first hand-offs: default hand-offs never activate tabs or focus windows; the
// durable pending badge + compact popup list + privacy-safe notification dedupe, survive restarts
// and clear on resolution; explicit focus is opt-in, quiet returns a structured blocker; a
// notification click only opens the exact verified tab and never answers/approves; debugger
// detaches and email-only pages are connection recovery / optional login, not authentication.
import assert from "node:assert/strict";
import test from "node:test";

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: () => listeners.size > 0,
    fire: (...args) => [...listeners].map((fn) => fn(...args)),
  };
}

const storage = new Map();
const tabs = new Map();
const focusCalls = [];
const badgeCalls = [];
const notifications = [];
const clearedNotifications = [];
const onClicked = event();
const onButtonClicked = event();
const onRemoved = event();
const onCommitted = event();
const onMessage = event();
let noticeText = "";
let inspectFrames = {
  loginForm: true,
  frames: [
    {
      url: "chrome-extension://other/menu.html",
      left: 0,
      top: 0,
      width: 220,
      height: 120,
      visible: true,
    },
  ],
};
let failAttach = false;

function addTab(id, overrides = {}) {
  const tab = {
    id,
    windowId: 3,
    active: false,
    discarded: false,
    status: "complete",
    url: "https://shop.example/login?token=secret-token#frag",
    title: "Sign in",
    ...overrides,
  };
  tabs.set(id, tab);
  return tab;
}

globalThis.chrome = {
  runtime: {
    id: "self",
    onMessage,
    onInstalled: event(),
    onStartup: event(),
    getURL: (path) => "chrome-extension://self/" + path,
    getContexts: async () => [],
    sendMessage: async () => undefined,
  },
  tabs: {
    get: async (tabId) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error("No tab with id " + tabId);
      return { ...tab };
    },
    query: async () => [],
    update: async (tabId, change) => {
      if (change?.active) focusCalls.push(["tabs.update", tabId, change]);
      return tabs.get(tabId) ?? {};
    },
    create: async (options) => {
      if (options?.active) focusCalls.push(["tabs.create", options.active]);
      return { id: 999, windowId: options?.windowId ?? 3, ...options };
    },
    onRemoved,
    onUpdated: event(),
    onActivated: event(),
    onReplaced: event(),
    onCreated: event(),
  },
  windows: {
    get: async (id) => ({ id, focused: false, state: "normal" }),
    update: async (id, change) => {
      if (change?.focused) focusCalls.push(["windows.update", id, change]);
      return { id, ...change };
    },
    create: async (options) => {
      if (options?.focused) focusCalls.push(["windows.create", options.focused]);
      return {
        id: 8,
        focused: Boolean(options?.focused),
        tabs: [{ id: 88, windowId: 8, active: true }],
      };
    },
    getAll: async () => [
      { id: 3, focused: true, type: "normal" },
      { id: 7, focused: false, type: "normal" },
    ],
    onFocusChanged: event(),
    onRemoved: event(),
  },
  notifications: {
    create: async (id, options) => {
      notifications.push({ id, options });
      return id;
    },
    clear: async (id) => {
      clearedNotifications.push(id);
      return true;
    },
    onClicked,
    onButtonClicked,
    onClosed: event(),
  },
  webNavigation: { onCommitted },
  debugger: {
    attach: async () => {
      if (failAttach)
        throw new Error("Cannot access a chrome-extension:// URL of different extension");
    },
    detach: async () => undefined,
    getTargets: async () => [],
    sendCommand: async (_debuggee, method, params) => {
      if (method === "Runtime.evaluate") return { result: { value: undefined } };
      return {};
    },
    onEvent: event(),
    onDetach: event(),
  },
  scripting: {
    executeScript: async (details) => {
      if (details?.func?.name === "inspectExtensionFramesInPage")
        return [{ result: structuredClone(inspectFrames) }];
      if (details?.func?.name === "probe")
        return [{ frameId: 0, result: { password: false, agent: false, filled: false } }];
      if (details?.args?.[0]?.text) noticeText = details.args[0].text;
      return [];
    },
  },
  action: {
    setBadgeText: async (details) => badgeCalls.push(["setBadgeText", details]),
    setBadgeBackgroundColor: async (details) =>
      badgeCalls.push(["setBadgeBackgroundColor", details]),
    setTitle: async (details) => badgeCalls.push(["setTitle", details]),
  },
  storage: {
    local: {
      get: async (keys) => {
        if (keys === null || keys === undefined) return Object.fromEntries(storage);
        const names = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(
          names
            .filter((name) => storage.has(name))
            .map((name) => [name, structuredClone(storage.get(name))]),
        );
      },
      set: async (items) => {
        for (const [key, value] of Object.entries(items)) storage.set(key, structuredClone(value));
      },
      remove: async (keys) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) storage.delete(key);
      },
      onChanged: event(),
    },
    session: {
      get: async () => ({}),
      set: async () => undefined,
      remove: async () => undefined,
      onChanged: event(),
    },
  },
};

const { configureEngine } = await import("../dist/engine-config.js");
const { installEngineListeners } = await import("../dist/native-engine-install.js");
const { handOffToUser, handleHandoffAnswer, handoffFor, waitingList } =
  await import("../dist/native-browser-handoff.js");
const {
  forgetPendingHandoff,
  listPendingHandoffRecords,
  notifyPendingHandoff,
  pendingHandoffRecord,
  privacySafeNotification,
  rememberPendingHandoff,
  resetPendingHandoffsForTest,
  restorePendingHandoffs,
  verifyPendingHandoffTab,
  handoffNotificationId,
} = await import("../dist/native-browser-handoff-inbox.js");
const { classifyHandoffCategory, classifyLoginBarrier, handoffReasonLabel, safeOrigin } =
  await import("../dist/native-browser-handoff-mode.js");
const { classifyExtensionFrames } =
  await import("../dist/native-browser-extension-frame-diagnosis.js");
const { classifyHumanGate, gateCleared } = await import("../dist/native-browser-handoff-gates.js");
const { bindBrowserSession, releaseBrowserSessions } =
  await import("../dist/native-browser-session.js");
const { setOwnerTitle } = await import("../dist/native-browser-owner.js");
const { signInToPage } = await import("../dist/native-browser-signin.js");
const { createTab } = await import("../dist/native-browser-open-tab.js");
const { withBrowserDebugger } = await import("../dist/native-browser-session.js");

configureEngine({ hideAgentCursor: () => Promise.resolve(true) });
try {
  installEngineListeners();
} catch {
  // Listener installs for unrelated engine APIs may fail in this small stub; the hand-off ones run.
}

function sendRealMessage(message) {
  return new Promise((resolve) => {
    let settled = false;
    let pending = false;
    const reply = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    for (const fn of [...onMessage.listeners]) {
      const result = fn(message, { id: "self" }, reply);
      if (result === true) pending = true;
      else if (result !== undefined) reply(result);
    }
    if (!pending && !settled) reply(undefined);
  });
}

async function pendingRecord(tabId) {
  for (let i = 0; i < 120; i++) {
    const rows = await listPendingHandoffRecords();
    const row = rows.find((item) => item.tabId === tabId);
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("pending hand-off record for tab " + tabId);
}

async function until(fn, label) {
  for (let i = 0; i < 120 && !fn(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(fn(), label);
}

function globalBadge() {
  const texts = badgeCalls.filter(
    ([method, details]) => method === "setBadgeText" && !("tabId" in details),
  );
  return texts.length ? texts.at(-1)[1].text : undefined;
}

test.beforeEach(async () => {
  focusCalls.length = 0;
  badgeCalls.length = 0;
  notifications.length = 0;
  clearedNotifications.length = 0;
  noticeText = "";
  failAttach = false;
  inspectFrames = {
    loginForm: true,
    frames: [
      {
        url: "chrome-extension://other/menu.html",
        left: 0,
        top: 0,
        width: 220,
        height: 120,
        visible: true,
      },
    ],
  };
  storage.delete("graftHandoffMode");
  storage.delete("graftHandoffNotifications");
  for (const tab of [...tabs.values()]) {
    await forgetPendingHandoff(tab.id);
    if (handoffFor(tab.id))
      handleHandoffAnswer({
        kind: "browser.code.handoff-answer",
        tabId: tab.id,
        answer: "cancelled",
      });
  }
  resetPendingHandoffsForTest();
});

test.afterEach(async () => {
  await releaseBrowserSessions().catch(() => undefined);
  resetPendingHandoffsForTest();
});

test("default notification-first hand-off never focuses, shows one privacy-safe notice and dedupes", async () => {
  const tabId = 101;
  addTab(tabId);
  bindBrowserSession(tabId, "chat-1");
  setOwnerTitle("chat-1", "Film shopping");
  const run = handOffToUser(tabId, "Please sign in with hunter2 secret", () => true, undefined, {
    kind: "auth",
  });
  const record = await pendingRecord(tabId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    focusCalls,
    [],
    "default hand-off never activates the tab or focuses its window",
  );
  assert.equal(globalBadge(), "1");
  assert.equal(notifications.length, 1);
  const notification = notifications[0];
  assert.equal(notification.id, handoffNotificationId({ tabId, startedAt: record.startedAt }));
  assert.equal(notification.options.title, "Graft needs you to sign in");
  assert.equal(notification.options.message, "https://shop.example · Sign-in needed");
  assert.equal(notification.options.requireInteraction, true);
  assert.equal(notification.options.buttons[0].title, "Open tab");
  const shown = JSON.stringify(notification.options);
  assert.doesNotMatch(shown, /secret-token|hunter2|frag|login/);
  // A repeated trigger for the same request never spams a second desktop notification.
  await notifyPendingHandoff(record, { mode: "notify", desktopEnabled: true });
  await notifyPendingHandoff(await pendingRecord(tabId), { mode: "notify", desktopEnabled: true });
  assert.equal(notifications.length, 1, "one notification per pending request");
  const rows = await waitingList();
  assert.equal(rows[0].origin, "https://shop.example");
  assert.equal(rows[0].agent, "Film shopping");
  assert.equal(rows[0].reason, "Sign-in needed");
  assert.equal(rows[0].category, "genuine_sign_in");
  // Opening from the popup or notification is explicit, opens the verified tab, and answers nothing.
  const opened = await sendRealMessage({ kind: "graft.handoff.open", id: record.id });
  assert.deepEqual(opened, { ok: true, tabId });
  assert.deepEqual(focusCalls, [
    ["tabs.update", tabId, { active: true }],
    ["windows.update", 3, { focused: true }],
  ]);
  assert.ok(handoffFor(tabId), "opening the tab never answers the hand-off");
  assert.ok(pendingHandoffRecord(record.id), "opening the tab never approves it");
  // Notification click also only opens; never answers.
  focusCalls.length = 0;
  onClicked.fire(notification.id);
  await until(() => focusCalls.length === 2, "notification click opens the verified tab");
  assert.ok(handoffFor(tabId), "notification click is not approval");
  // Resume is the explicit user action that resolves the hand-off and clears the badge.
  const resumed = await sendRealMessage({ kind: "graft.handoff.resume", id: record.id });
  assert.deepEqual(resumed, { ok: true });
  assert.equal(await run, "done");
  await until(() => globalBadge() === "", "badge cleared on resolution");
  assert.equal(notifications.length, 1);
  assert.ok(clearedNotifications.includes(notification.id), "notification cleared on resolution");
  assert.deepEqual(await listPendingHandoffRecords(), []);
});

test("focus mode is explicit opt-in and fronts the hand-off tab with its banner", async () => {
  storage.set("graftHandoffMode", "focus");
  const tabId = 102;
  addTab(tabId);
  const run = handOffToUser(tabId, "Please sign in", () => true, undefined, { kind: "auth" });
  await pendingRecord(tabId);
  await until(() => focusCalls.length === 2, "focus mode fronts tab and window");
  assert.deepEqual(focusCalls, [
    ["tabs.update", tabId, { active: true }],
    ["windows.update", 3, { focused: true }],
  ]);
  assert.match(noticeText, /Graft is switching this tab to front because it needs you here/);
  handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId, answer: "cancelled" });
  assert.equal(await run, "cancelled");
});

test("quiet mode returns a structured blocker without focus or notifications and stays resumable", async () => {
  storage.set("graftHandoffMode", "quiet");
  const tabId = 103;
  addTab(tabId);
  const outcome = await handOffToUser(tabId, "Pay for the order?", () => true, undefined, {
    kind: "cliff-edge",
    actionLabel: "Pay $42.10",
  });
  assert.deepEqual(
    {
      blocked: outcome.blocked,
      mode: outcome.mode,
      category: outcome.category,
      origin: outcome.origin,
      actionLabel: outcome.actionLabel,
    },
    {
      blocked: true,
      mode: "quiet",
      category: "protected_action",
      origin: "https://shop.example",
      actionLabel: "Pay $42.10",
    },
  );
  assert.equal(outcome.reason, "handoff_pending");
  assert.deepEqual(focusCalls, []);
  assert.equal(notifications.length, 0);
  assert.equal(globalBadge(), "1");
  const [row] = await listPendingHandoffRecords();
  assert.equal(row.id, outcome.requestId);
  assert.equal(row.category, "protected_action");
  const dismissed = await sendRealMessage({ kind: "graft.handoff.dismiss", id: row.id });
  assert.deepEqual(dismissed, { ok: true });
  await until(() => globalBadge() === "", "quiet pending cleared by dismiss");
  assert.deepEqual(await listPendingHandoffRecords(), []);
});

test("desktop notifications are optional while the badge and popup list still work", async () => {
  storage.set("graftHandoffNotifications", false);
  const tabId = 105;
  addTab(tabId);
  const run = handOffToUser(tabId, "Please verify", () => true);
  await pendingRecord(tabId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(notifications.length, 0);
  assert.equal(globalBadge(), "1");
  handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId, answer: "cancelled" });
  assert.equal(await run, "cancelled");
});

test("open never focuses a tab that moved to another origin and never answers the hand-off", async () => {
  const tabId = 104;
  addTab(tabId);
  const run = handOffToUser(tabId, "Please verify", () => true);
  const record = await pendingRecord(tabId);
  tabs.get(tabId).url = "https://evil.example/steal";
  const opened = await sendRealMessage({ kind: "graft.handoff.open", id: record.id });
  assert.deepEqual(opened, { ok: false, code: "ORIGIN_CHANGED" });
  assert.deepEqual(focusCalls, [], "a reused tab on another origin is never focused");
  assert.ok(handoffFor(tabId), "the hand-off is still waiting");
  handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId, answer: "cancelled" });
  assert.equal(await run, "cancelled");
});

test("multiple agents coexist, tab closure clears its record, restart restores only live records and expiry prunes", async () => {
  const first = 106;
  const second = 107;
  addTab(first);
  addTab(second);
  const runFirst = handOffToUser(first, "First agent needs you", () => true);
  const runSecond = handOffToUser(second, "Second agent needs you", () => true);
  await pendingRecord(first);
  await pendingRecord(second);
  assert.equal(globalBadge(), "2");
  tabs.delete(first);
  onRemoved.fire(first, {});
  await until(() => globalBadge() === "1", "closing one tab clears its pending count");
  assert.deepEqual(await runFirst, "cancelled");
  assert.equal(handoffFor(second)?.message, "Second agent needs you");
  handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId: second, answer: "cancelled" });
  assert.equal(await runSecond, "cancelled");
  await until(() => globalBadge() === "", "badge clears when both resolve");

  // Simulate a service-worker restart with a stored inbox: one live tab, one expired, one closed,
  // and a duplicate same-tab older record that must collapse to the newest.
  const live = 108;
  addTab(live);
  const now = 1_800_000_000_000;
  const stored = [
    {
      id: "108:100",
      tabId: live,
      startedAt: 100,
      expiresAt: now - 1,
      message: "expired",
      reason: "Agent needs you",
      category: "handoff",
      origin: "https://shop.example",
    },
    {
      id: "108:200",
      tabId: live,
      startedAt: now - 1000,
      expiresAt: now + 60_000,
      message: "old duplicate",
      reason: "Agent needs you",
      category: "handoff",
      origin: "https://shop.example",
    },
    {
      id: "108:300",
      tabId: live,
      startedAt: now - 500,
      expiresAt: now + 60_000,
      message: "live request",
      reason: "Sign-in needed",
      category: "genuine_sign_in",
      origin: "https://shop.example",
    },
    {
      id: "109:100",
      tabId: 109,
      startedAt: now - 500,
      expiresAt: now + 60_000,
      message: "closed tab",
      reason: "Agent needs you",
      category: "handoff",
      origin: "https://shop.example",
    },
  ];
  storage.set("graft-handoff-pending", stored);
  resetPendingHandoffsForTest();
  badgeCalls.length = 0;
  const restored = await restorePendingHandoffs(now);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].message, "live request");
  assert.equal(globalBadge(), "1");
  // Expiry prunes the stale request and clears the badge.
  const pruned = await restorePendingHandoffs(now + 120_000);
  assert.deepEqual(pruned, []);
  assert.equal(globalBadge(), "");
});

test("hand-off classification separates connection recovery, optional login, genuine sign-in, consent and protected actions", () => {
  assert.equal(classifyHandoffCategory({ debuggerDetached: true }), "connection_recovery");
  assert.equal(
    classifyHandoffCategory({ connectionIssue: true, kind: "auth" }),
    "connection_recovery",
    "DEBUGGER_DETACHED alone is not auth",
  );
  assert.equal(
    classifyHandoffCategory({ page: { emailField: true, passwordField: false, loginWall: true } }),
    "optional_login",
  );
  assert.equal(
    classifyLoginBarrier({ emailField: true, passwordField: false, loginWall: false }),
    "optional_login",
  );
  assert.equal(
    classifyHandoffCategory({
      kind: "auth",
      page: { passwordField: true, loginWall: true, verifiedSignIn: true },
    }),
    "genuine_sign_in",
  );
  assert.equal(
    classifyLoginBarrier({ emailField: true, passwordField: true, loginWall: true }),
    "genuine_sign_in",
  );
  assert.equal(classifyHandoffCategory({ page: { consent: true } }), "consent");
  assert.equal(classifyHandoffCategory({ kind: "captcha" }), "protected_action");
  assert.equal(
    classifyHandoffCategory({ kind: "cliff-edge", actionLabel: "Pay" }),
    "protected_action",
  );
  assert.equal(
    handoffReasonLabel("protected_action", { actionLabel: "Pay $5" }),
    "Approval needed: Pay $5",
  );
  // An email-only page with a foreign frame is a stray frame (safe eviction), not an auth wall.
  assert.equal(
    classifyExtensionFrames({
      loginForm: false,
      optionalLogin: true,
      frames: [
        {
          url: "chrome-extension://other/x",
          left: 0,
          top: 0,
          width: 200,
          height: 100,
          visible: true,
        },
      ],
    }),
    "stray_extension_frame",
  );
  assert.equal(safeOrigin("https://user:pass@example.com/a?token=1#x"), "https://example.com");
  assert.equal(safeOrigin("javascript:alert(1)"), "");
  const notification = privacySafeNotification({
    category: "genuine_sign_in",
    kind: "auth",
    origin: "https://example.com",
  });
  assert.doesNotMatch(JSON.stringify(notification), /token|secret|password/i);
  assert.equal(
    verifyPendingHandoffTab(
      { tabId: 1, origin: "https://example.com", expectedOrigin: "https://example.com" },
      { id: 1, url: "https://other.example/" },
    ).code,
    "ORIGIN_CHANGED",
  );
  // Free help/product copy never becomes a payment gate without payment markup, and a hash-only
  // URL change never clears a gate or approves anything.
  assert.equal(
    classifyHumanGate({ text: "Pay now to place order and confirm payment" }),
    undefined,
  );
  const captcha = classifyHumanGate({ hasCaptcha: true });
  assert.equal(
    gateCleared(
      captcha,
      { url: "https://example.com/login#a", text: "Verify you are human", hasCaptcha: true },
      { url: "https://example.com/login#b", text: "Verify you are human", hasCaptcha: true },
    ),
    false,
  );
});

test("a generic blocked chrome-extension frame does not create an auth hand-off", async () => {
  const tabId = 120;
  addTab(tabId);
  bindBrowserSession(tabId, "chat-generic");
  failAttach = true;
  inspectFrames = {
    loginForm: true,
    frames: [
      {
        url: "chrome-extension://other/menu.html",
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        visible: false,
      },
    ],
  };
  await assert.rejects(
    withBrowserDebugger(tabId, async () => "never"),
    (error) => {
      assert.equal(error.message, "DEBUGGER_DETACHED");
      assert.match(error.detail, /blocked by another extension/);
      return true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(handoffFor(tabId), undefined, "no hand-off card or wait was created");
  assert.deepEqual(await listPendingHandoffRecords(), []);
  assert.equal(notifications.length, 0);
  assert.deepEqual(focusCalls, []);
  assert.equal(classifyHandoffCategory({ debuggerDetached: true }), "connection_recovery");
});

test("an explicit sign-in blocked by a confirmed visible manager popup on a password page raises notification-first auth, hidden frames do not", async () => {
  // Hidden frame: connection recovery, no auth hand-off.
  const hiddenTab = 121;
  addTab(hiddenTab, { url: "https://login.test/" });
  bindBrowserSession(hiddenTab, "chat-signin");
  inspectFrames = {
    loginForm: true,
    frames: [
      {
        url: "chrome-extension://other/menu.html",
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        visible: false,
      },
    ],
  };
  failAttach = true;
  await assert.rejects(
    signInToPage(hiddenTab, {}, async () => ({})),
    /DEBUGGER_DETACHED|different extension|blocked/,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(handoffFor(hiddenTab), undefined);
  assert.deepEqual(await listPendingHandoffRecords(), []);

  // Visible popup + password form: genuine sign-in -> notification-first auth hand-off, no focus.
  focusCalls.length = 0;
  notifications.length = 0;
  const realTab = 122;
  addTab(realTab, { url: "https://login.test/" });
  bindBrowserSession(realTab, "chat-signin-2");
  inspectFrames = {
    loginForm: true,
    frames: [
      {
        url: "chrome-extension://other/menu.html",
        left: 0,
        top: 0,
        width: 240,
        height: 120,
        visible: true,
      },
    ],
  };
  await assert.rejects(
    signInToPage(realTab, {}, async () => ({})),
    /DEBUGGER_DETACHED|different extension|blocked/,
  );
  const record = await pendingRecord(realTab);
  assert.equal(record.kind, "auth");
  assert.equal(record.category, "genuine_sign_in");
  assert.deepEqual(focusCalls, [], "the auth hand-off stays notification-first");
  assert.equal(notifications.length, 1);
  assert.ok(handoffFor(realTab));
  handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId: realTab, answer: "cancelled" });
  await until(() => !handoffFor(realTab), "auth wait ends on cancel");
});

test("openTab and signIn never activate a background tab or open a focused window by default", async () => {
  storage.set("graftBackgroundMode", true);
  inspectFrames = { loginForm: false, frames: [] };
  const step = {
    op: "openTab",
    clientInstanceId: "00000000-0000-4000-8000-000000000001",
    url: "https://example.test/",
    foreground: true,
  };
  const { tab } = await createTab(step, "chat-x", "tabs");
  assert.equal(tab.active, false, "a foreground request is held in the default background run");
  assert.deepEqual(focusCalls, []);
  const windowed = await createTab(
    { ...step, space: "tabs", window: { width: 800, height: 600 } },
    "chat-x",
    "tabs",
  );
  assert.equal(windowed.tab.id, 88);
  assert.deepEqual(
    focusCalls.filter(([kind]) => kind === "windows.create"),
    [],
    "a window request opens unfocused in background mode",
  );
  // Sign-in without {bringToFront:true}: fails on the debugger, zero focus calls.
  const signInTab = 130;
  addTab(signInTab, { url: "https://login.test/" });
  bindBrowserSession(signInTab, "chat-signin-3");
  failAttach = true;
  focusCalls.length = 0;
  await assert.rejects(
    signInToPage(signInTab, {}, async () => ({})),
    /DEBUGGER_DETACHED|different extension|blocked|Unsupported/,
  );
  assert.deepEqual(focusCalls, [], "sign-in without bringToFront never fronts its tab");
  // With the explicit opt-in it fronts exactly once.
  failAttach = true;
  await assert.rejects(
    signInToPage(signInTab, { bringToFront: true }, async () => ({})),
    /DEBUGGER_DETACHED|different extension|blocked|Unsupported/,
  );
  assert.deepEqual(focusCalls, [
    ["tabs.update", signInTab, { active: true }],
    ["windows.update", 3, { focused: true }],
  ]);
});
