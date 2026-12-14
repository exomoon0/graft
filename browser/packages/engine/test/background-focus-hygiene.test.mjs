// Routine work never takes the person's screen. A click, fill, navigation or screenshot issues
// zero Page.bringToFront, zero tab activation and zero window focus; only the few genuine
// foreground paths switch, and each one paints a reason first. These tests pin both halves down:
// the quiet routine path and the loud, explained foreground path.
import assert from "node:assert/strict";
import test from "node:test";

const focusCalls = [];
const notices = [];
const sent = [];

function tabInfo(id) {
  return {
    id,
    windowId: 3,
    active: false,
    discarded: false,
    status: "complete",
    url: "https://example.test/",
  };
}

function payload(method, params) {
  if (method === "Page.getLayoutMetrics")
    return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
  if (method === "Runtime.evaluate") return { result: { objectId: "obj-1", value: "ok" } };
  if (method === "Runtime.callFunctionOn")
    return {
      result: {
        value: {
          position: 0,
          extent: 1000,
          viewport: 400,
          visible: true,
          enabled: true,
          editable: true,
          x: 12,
          y: 24,
          hit: true,
        },
      },
    };
  if (method === "DOM.resolveNode") return { object: { objectId: "node-1" } };
  if (method === "DOM.describeNode") return { node: { backendNodeId: 5 } };
  if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
  if (method === "Page.getFrameTree")
    return { frameTree: { frame: { id: "f1", url: "https://example.test/", loaderId: "L" } } };
  if (method === "DOM.getFrameOwner") return { backendNodeId: 9 };
  if (method === "DOM.getBoxModel")
    return {
      model: { content: [3, 4, 30, 4, 30, 20, 3, 20], border: [1, 2, 20, 2, 20, 16, 1, 16] },
    };
  if (method === "Accessibility.getFullAXTree") return { nodes: [] };
  if (method === "Page.captureScreenshot") return { data: "img" };
  return {};
}

function chromeCall(path, args) {
  if (path === "debugger.sendCommand") {
    const [, method, params] = args;
    sent.push(method);
    if (method === "Page.bringToFront") focusCalls.push(["cdp", "Page.bringToFront"]);
    return payload(method, params);
  }
  if (path === "debugger.attach" || path === "debugger.detach") return undefined;
  if (path === "debugger.getTargets") return [];
  if (path === "tabs.get") return tabInfo(args[0]);
  if (path === "tabs.query") return [];
  if (path === "tabs.update") {
    const [id, change] = args;
    if (change?.active) focusCalls.push(["tabs.update", id, change]);
    return tabInfo(id);
  }
  if (path === "tabs.create") {
    const [options] = args;
    if (options?.active) focusCalls.push(["tabs.create", options.active]);
    return { id: 12, windowId: 3, url: options?.url ?? "about:blank" };
  }
  if (path === "windows.update") {
    const [id, change] = args;
    if (change?.focused) focusCalls.push(["windows.update", id, change]);
    return { id, ...change };
  }
  if (path === "windows.create") {
    const [options] = args;
    if (options?.focused) focusCalls.push(["windows.create", options.focused]);
    return { id: 4, focused: Boolean(options?.focused), tabs: [tabInfo(21)] };
  }
  if (path === "windows.get") return { id: args[0], focused: true, state: "normal" };
  if (path === "windows.getAll") return [];
  if (path === "scripting.executeScript") {
    const [detail] = args;
    const notice = detail?.args?.[0];
    if (notice?.text) notices.push(notice.text);
    return [];
  }
  if (path === "runtime.getURL") return "chrome-extension://graft/" + String(args[0]);
  if (path === "storage.local.get" || path === "storage.session.get") return {};
  return {};
}

function node(path) {
  return new Proxy(function chromeFn() {}, {
    get(_target, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      if (prop === "addListener") return () => undefined;
      if (prop === "removeListener") return () => undefined;
      if (prop === "hasListener") return () => false;
      return node(path ? `${path}.${prop}` : prop);
    },
    apply(_target, _thisArg, args) {
      return Promise.resolve(chromeCall(path, args));
    },
  });
}

const realChrome = globalThis.chrome;
globalThis.chrome = node("");

const { configureEngine } = await import("../dist/engine-config.js");
const { captureViewport } = await import("../dist/native-browser-viewport-capture.js");
const { navigateReady } = await import("../dist/native-browser-navigation.js");
const { performAction, executeInteraction, fillNode } =
  await import("../dist/native-browser-input.js");
const { bringTabToFront } = await import("../dist/code-tab-front.js");
const { announceForeground, focusReasonText, FOCUS_NOTICE_SELECTOR } =
  await import("../dist/native-browser-focus-notice.js");
const { bringTabForward } = await import("../dist/cdp/send.js");
const { placementSpace } = await import("../dist/native-browser-placement.js");
const { tabMode } = await import("../dist/native-browser-tab-mode.js");

configureEngine({
  agentGlow: () => Promise.resolve(false),
  hideAgentCursor: () => Promise.resolve(true),
});

function target(tabId) {
  return {
    clientInstanceId: "00000000-0000-4000-8000-000000000001",
    browserRunId: "00000000-0000-4000-8000-000000000002",
    tabId,
    tabIncarnation: "00000000-0000-4000-8000-000000000003",
  };
}

function actionRequest(tabId, step) {
  return {
    kind: "browser.operation",
    requestId: "00000000-0000-4000-8000-000000000004",
    operationId: "op",
    toolCallId: "tool",
    chatId: "chat",
    step,
  };
}

/** Waits for a call to settle; a routine action may stop on its own guard, but never on focus. */
async function settles(run) {
  const timer = new Promise((resolve) => setTimeout(resolve, 4_000));
  await Promise.race([
    Promise.resolve(run()).then(
      () => undefined,
      () => undefined,
    ),
    timer,
  ]);
}

test.beforeEach(() => {
  focusCalls.length = 0;
  notices.length = 0;
  sent.length = 0;
});

test("a routine screenshot never brings its tab or window to the front", async () => {
  await captureViewport({ tabId: 11 }, "jpeg");
  assert.ok(sent.includes("Page.captureScreenshot"));
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a routine goto never brings its tab or window to the front", async () => {
  await settles(() => navigateReady(12, "https://example.test/next", 40));
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a routine pointer click dispatches its press without any tab or window focus", async () => {
  const step = {
    op: "pointer",
    target: target(13),
    action: "click",
    x: 120,
    y: 80,
  };
  await executeInteraction({ tabId: 13 }, step);
  assert.ok(sent.includes("Input.dispatchMouseEvent"));
  assert.ok(sent.includes("Emulation.setFocusEmulationEnabled"));
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a routine fill runs under focus emulation, never a tab focus", async () => {
  // The fill itself may stop on its own guards; what must never happen is a real focus switch.
  await fillNode({ tabId: 14 }, 5, "hello").catch(() => undefined);
  assert.ok(sent.includes("Emulation.setFocusEmulationEnabled"));
  assert.ok(sent.includes("Runtime.callFunctionOn") || sent.includes("DOM.resolveNode"));
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a routine click step never brings its tab or window to the front", async () => {
  await settles(() =>
    performAction(
      actionRequest(13, {
        op: "click",
        target: target(13),
        element: { kind: "ref", ref: "e1" },
        observe: false,
      }),
      async () => undefined,
    ),
  );
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a routine fill step never brings its tab or window to the front", async () => {
  await settles(() =>
    performAction(
      actionRequest(14, {
        op: "fill",
        target: target(14),
        element: { kind: "ref", ref: "e1" },
        value: "hello",
        observe: false,
      }),
      async () => undefined,
    ),
  );
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("a hung read wakes its tab without activating it or focusing its window", () => {
  bringTabForward(17);
  assert.ok(sent.includes("Page.setWebLifecycleState"));
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test("background mode holds page.bringToFront back without a switch or a banner", async () => {
  const calls = [];
  const api = {
    tabs: {
      get: async (id) => tabInfo(id),
      update: async (id, change) => calls.push(["tab", id, change]),
    },
    tabGroups: { get: async () => undefined, update: async () => undefined },
    windows: { update: async (id, change) => calls.push(["window", id, change]) },
  };
  const result = await bringTabToFront({ target: { tabId: 42 } }, api, {
    backgroundMode: true,
    agentInFront: false,
  });
  assert.equal(result.heldInBackground, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, []);
});

test("the sign-in opt-in fronts exactly once, and only with {bringToFront: true}", async () => {
  const frontApi = () => {
    const calls = [];
    return {
      calls,
      api: {
        tabs: {
          get: async (id) => tabInfo(id),
          update: async (id, change) => calls.push(["tab", id, change]),
        },
        tabGroups: { get: async () => undefined, update: async () => undefined },
        windows: { update: async (id, change) => calls.push(["window", id, change]) },
      },
    };
  };
  // Absent or false: background mode holds it, zero activation, zero window focus.
  for (const request of [
    { target: { tabId: 42 } },
    { target: { tabId: 42 }, bringToFront: false },
  ]) {
    const { calls, api } = frontApi();
    const held = await bringTabToFront(request, api, {
      backgroundMode: true,
      agentInFront: false,
    });
    assert.equal(held.heldInBackground, true, JSON.stringify(request));
    assert.deepEqual(calls, [], JSON.stringify(request));
    assert.deepEqual(notices, [], JSON.stringify(request));
  }
  // {bringToFront: true}: the one sanctioned steal (sign-in / password-manager autofill),
  // exactly one tab activation and one window focus, and the banner still paints first.
  const { calls, api } = frontApi();
  const opted = await bringTabToFront({ target: { tabId: 42 }, bringToFront: true }, api, {
    backgroundMode: true,
    agentInFront: false,
  });
  assert.equal(opted.active, true);
  assert.deepEqual(calls, [
    ["tab", 42, { active: true }],
    ["window", 3, { focused: true }],
  ]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Graft is switching this tab to front because you asked to see it\.$/);
});

test("an explicit foreground switch fronts and says why", async () => {
  const calls = [];
  const api = {
    tabs: {
      get: async (id) => tabInfo(id),
      update: async (id, change) => calls.push(["tab", id, change]),
    },
    tabGroups: { get: async () => undefined, update: async () => undefined },
    windows: { update: async (id, change) => calls.push(["window", id, change]) },
  };
  const result = await bringTabToFront({ target: { tabId: 42 } }, api, {
    backgroundMode: true,
    agentInFront: false,
    explicitForeground: true,
  });
  assert.equal(result.active, true);
  assert.deepEqual(calls, [
    ["tab", 42, { active: true }],
    ["window", 3, { focused: true }],
  ]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Graft is switching this tab to front because you asked to see it\.$/);
});

test("Work in front fronts with its own reason, and background-off fronts too", async () => {
  const inFront = {
    tabs: { get: async (id) => tabInfo(id), update: async () => undefined },
    windows: { update: async () => undefined },
  };
  await bringTabToFront({ target: { tabId: 1 } }, inFront, {
    backgroundMode: true,
    agentInFront: true,
  });
  assert.match(notices[0], /because Work in front is on\.$/);

  notices.length = 0;
  const policyOff = {
    tabs: { get: async (id) => tabInfo(id), update: async () => undefined },
    windows: { update: async () => undefined },
  };
  await bringTabToFront({ target: { tabId: 1 } }, policyOff, {
    backgroundMode: false,
    agentInFront: false,
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Graft is switching this tab to front because you asked to see it\.$/);
});

test("every foreground reason names itself in plain words", () => {
  for (const reason of ["handoff", "signin", "visible-window", "work-in-front", "explicit"]) {
    const text = focusReasonText(reason);
    assert.match(text, /^Graft is switching this tab to front because /, reason);
  }
  assert.match(focusReasonText("handoff", "Please sign in"), /it needs you here: Please sign in$/);
  assert.match(focusReasonText("signin"), /saved sign-ins on a visible tab/);
});

test("the banner host uses an opaque marker and is painted into the isolated world", () => {
  assert.match(FOCUS_NOTICE_SELECTOR, /^\[data-v-[0-9a-f]+\="focus-notice"\]$/);
});

test("announcing a hand-off paints the tab's banner without moving any tab", async () => {
  await announceForeground(15, "handoff", "Approve the payment");
  assert.deepEqual(focusCalls, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /needs you here: Approve the payment$/);
});

test("the default tab placement opens no window of its own and steals no focus", async () => {
  // Nothing stored: the mode in force is the shared-group default, so a new background tab
  // goes inactive into the user's existing window — placementSpace returning "tabs" is the
  // branch openTab takes chrome.tabs.create in the current window on, never spaceWindow().
  // Resolving it must also issue zero focus calls and paint zero notices.
  assert.equal(await tabMode(), "shared-group");
  assert.equal(await placementSpace({ background: true }, () => "window"), "tabs");
  assert.equal(await placementSpace({}, () => "window"), "tabs");
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(notices, []);
});

test.after(() => {
  globalThis.chrome = realChrome;
});
