import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome ??= {};
globalThis.chrome.tabs ??= { get: async () => undefined };
globalThis.chrome.debugger ??= { onEvent: { addListener: () => {} } };

const {
  ACTION_NETWORK_CAP_MS,
  ACTION_NETWORK_QUIET_MS,
  ActionNetworkCollector,
  formatActionNetworkLine,
  observeActionNetwork,
  redactNetworkUrl,
} = await import("../dist/observe/action-network.js");
const { changedIds, clearBaselines, rememberNodes, seedBaseline } =
  await import("../dist/observe/baseline.js");
const { browserActionReceiptApi } = await import("../dist/code-api-action-receipt.js");
const { hintTargets } = await import("../dist/observe/hints.js");
const { scopeAxToTopModal } = await import("../dist/observe/modal-scope.js");
const { scrollFramesExpression, oopifHitTestSyncExpression } =
  await import("../dist/scroll-settle.js");
const { scrollNearest, framePoint } = await import("../dist/native-browser-input-page.js");
const {
  MAX_BFCACHE_SNAPSHOTS,
  archiveSnapshotForBfcache,
  clearBfcacheSnapshots,
  isSnapshotValid,
  resetSnapshotRegistry,
  restoreBfcacheSnapshot,
  snapshotRefMap,
} = await import("../dist/native-browser-snapshot-registry.js");
const { forgetTabKeepMode, getTabKeepMode, parseTabKeepMode, reapplyTabKeepMode, setTabKeepMode } =
  await import("../dist/tab-keepalive.js");

function createFakeTap() {
  const handlers = new Set();
  return {
    on(fn) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    emit(method, params = {}) {
      for (const fn of handlers) fn({ method, params });
    },
  };
}

function createFakeClock(start = 1000) {
  let time = start;
  return {
    now: () => time,
    advance: (ms) => {
      time += ms;
    },
    sleep: async (ms) => {
      time += ms;
    },
  };
}

test("action network ignores images/fonts/stylesheets/beacons and tracks XHR/Fetch/Script/Document", () => {
  const collector = new ActionNetworkCollector(0);
  for (const type of ["Image", "Font", "Stylesheet", "Ping", "Beacon", "WebSocket"]) {
    collector.handle(
      {
        method: "Network.requestWillBeSent",
        params: {
          requestId: `ignore-${type}`,
          type,
          request: { method: "GET", url: `https://example.com/${type}` },
        },
      },
      10,
    );
  }
  collector.handle(
    {
      method: "Network.requestWillBeSent",
      params: {
        requestId: "r1",
        type: "Fetch",
        request: { method: "POST", url: "https://example.com/api/orders" },
      },
    },
    20,
  );
  collector.handle(
    {
      method: "Network.responseReceived",
      params: { requestId: "r1", response: { status: 503, headers: {} } },
    },
    80,
  );
  collector.handle({ method: "Network.loadingFinished", params: { requestId: "r1" } }, 90);
  const summary = collector.summary(200);
  assert.equal(summary.requests, 1);
  assert.equal(summary.settled, true);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].status, 503);
  assert.match(formatActionNetworkLine(summary), /failed: POST \/api\/orders 503/);
});

test("action network settles immediately on unread no-store response bodies", async () => {
  const tap = createFakeTap();
  const clock = createFakeClock(100);
  const { network } = await observeActionNetwork(
    tap,
    async () => {
      tap.emit("Network.requestWillBeSent", {
        requestId: "ns1",
        type: "Fetch",
        request: { method: "GET", url: "https://example.com/api/live" },
      });
      tap.emit("Network.responseReceived", {
        requestId: "ns1",
        response: { status: 200, headers: { "Cache-Control": "no-store, must-revalidate" } },
      });
      // Intentionally never emits Network.loadingFinished.
    },
    {
      now: clock.now,
      sleep: clock.sleep,
      capMs: ACTION_NETWORK_CAP_MS,
      quietMs: ACTION_NETWORK_QUIET_MS,
    },
  );
  assert.equal(network.requests, 1);
  assert.equal(network.settled, true);
  assert.equal(network.pending.length, 0);
  assert.ok(network.waitedMs < ACTION_NETWORK_CAP_MS);
});

test("action network ignores recurring setInterval polling noise", async () => {
  const tap = createFakeTap();
  const clock = createFakeClock(0);
  const pollingPaths = new Set(["GET /api/heartbeat"]);
  const { network } = await observeActionNetwork(
    tap,
    async () => {
      tap.emit("Network.requestWillBeSent", {
        requestId: "poll1",
        type: "Fetch",
        request: { method: "GET", url: "https://example.com/api/heartbeat" },
      });
    },
    {
      pollingPaths,
      now: clock.now,
      sleep: clock.sleep,
      capMs: ACTION_NETWORK_CAP_MS,
      quietMs: ACTION_NETWORK_QUIET_MS,
    },
  );
  assert.equal(network.requests, 0);
  assert.equal(network.settled, true);
  assert.equal(network.pending.length, 0);
});

test("action network caps failed requests (5), pending (5), pageErrors (3) and redacts URLs", () => {
  const collector = new ActionNetworkCollector(0);
  for (let i = 0; i < 8; i++) {
    collector.handle(
      {
        method: "Network.requestWillBeSent",
        params: {
          requestId: `f-${i}`,
          type: "Fetch",
          request: {
            method: "POST",
            url: `https://user:pass@example.com/api/fail/${i}?token=secret123#frag`,
          },
        },
      },
      10,
    );
    collector.handle(
      {
        method: "Network.responseReceived",
        params: { requestId: `f-${i}`, response: { status: 500, headers: {} } },
      },
      20,
    );
  }
  for (let i = 0; i < 5; i++) {
    collector.handle(
      {
        method: "Runtime.exceptionThrown",
        params: {
          exceptionDetails: { exception: { description: `TypeError: boom ${i}\n  at foo` } },
        },
      },
      30,
    );
  }
  const summary = collector.summary(1500);
  assert.equal(summary.settled, false);
  assert.equal(summary.failed.length, 5);
  assert.equal(summary.pending.length, 5);
  assert.equal(summary.pageErrors.length, 3);
  const redacted = redactNetworkUrl("https://user:pass@example.com/x?token=abc&ok=1#hash");
  assert.doesNotMatch(redacted, /user:pass|abc|#hash/);
  assert.match(redacted, /ok=1/);
});

test("seedBaseline seeds plain snapshot reads without overwriting explicit pins", () => {
  clearBaselines();
  const key = "tab:1:1";
  const initial = [{ backendNodeId: 10, role: "button", name: "Pay" }];
  assert.equal(seedBaseline(key, initial), true);
  // Second seed must not overwrite existing pin.
  assert.equal(seedBaseline(key, [{ backendNodeId: 10, role: "button", name: "Paid" }]), false);
  const delta = changedIds(key, [{ backendNodeId: 10, role: "button", name: "Paid" }], true);
  assert.ok(delta instanceof Set);
  assert.equal(delta.has(10), true);
  // Explicit pin overwrites.
  rememberNodes(key, [{ backendNodeId: 10, role: "button", name: "Paid" }], true);
  const afterPin = changedIds(key, [{ backendNodeId: 10, role: "button", name: "Paid" }], true);
  assert.equal(afterPin.size, 0);
});

test("actionReceipt includes structured network + 1-line summary and keeps preexisting semantics", async () => {
  const loc = {
    click: async () => ({
      effect: "unverifiable",
      outcome: "changed",
      receipt: {
        navigated: false,
        popups: [],
        network: {
          waitedMs: 142,
          requests: 1,
          settled: true,
          pending: [],
          failed: [{ method: "POST", url: "https://example.com/api/orders", status: 503 }],
          pageErrors: ["TypeError: boom"],
        },
      },
    }),
    getByRole: () => loc,
  };
  const page = {
    locator: () => loc,
    peek: async () => true,
    snapshot: async () => ({ view: "delta view", documentEpoch: 2 }),
  };
  const run = new Function(
    "browser",
    "__pressKeys",
    "__sleep",
    browserActionReceiptApi + "\nreturn __actionReceipt;",
  )({ page: () => page }, ["Enter"], async () => {});
  const out = await run(
    {},
    { kind: "click", target: "#pay" },
    { expect: { kind: "text", selector: "#status", contains: "Paid" } },
  );
  assert.equal(out.verification, "preexisting");
  assert.equal(out.network.failed[0].status, 503);
  assert.match(out.networkSummary, /POST \/api\/orders 503/);
  assert.match(out.networkSummary, /TypeError: boom/);
  assert.equal(out.delta, "delta view");
});

test("hintTargets annotates only empty or duplicate accessible names and skips named rows", () => {
  const nodes = [
    { axId: "1", role: "button", name: "", ref: "e1", backendNodeId: 1 },
    { axId: "2", role: "button", name: "Edit", ref: "e2", backendNodeId: 2 },
    { axId: "3", role: "button", name: "Edit", ref: "e3", backendNodeId: 3, parentAxId: "r2" },
    { axId: "4", role: "button", name: "Save changes", ref: "e4", backendNodeId: 4 },
    { axId: "r2", role: "row", name: "Red mug" },
  ];
  const targets = hintTargets(nodes).map((n) => n.axId);
  assert.deepEqual(targets, ["1", "2"]);
});

test("scopeAxToTopModal scopes to topmost open modal dialog and ignores non-modal pages", () => {
  const plain = [
    { nodeId: "root", role: { value: "RootWebArea" } },
    { nodeId: "btn", parentId: "root", role: { value: "button" }, name: { value: "Home" } },
  ];
  assert.equal(scopeAxToTopModal(plain).scoped, false);

  const nested = [
    { nodeId: "root", role: { value: "RootWebArea" } },
    { nodeId: "bg", parentId: "root", role: { value: "button" }, name: { value: "Behind" } },
    {
      nodeId: "d1",
      parentId: "root",
      role: { value: "dialog" },
      properties: [{ name: "modal", value: { value: true } }],
    },
    { nodeId: "d1b", parentId: "d1", role: { value: "button" }, name: { value: "Outer" } },
    {
      nodeId: "d2",
      parentId: "d1",
      role: { value: "alertdialog" },
      properties: [{ name: "modal", value: { value: true } }],
    },
    { nodeId: "d2b", parentId: "d2", role: { value: "button" }, name: { value: "Confirm" } },
  ];
  const scoped = scopeAxToTopModal(nested);
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.modal?.nodeId, "d2");
  assert.deepEqual(
    scoped.nodes.map((n) => n.nodeId),
    ["d2", "d2b"],
  );
});

test("scroll helpers use instant programmatic scroll and bounded 2-frame settle", () => {
  assert.match(scrollNearest.toString(), /behavior:\s*["']instant["']/);
  assert.match(framePoint.toString(), /behavior:\s*["']instant["']/);
  const expr = scrollFramesExpression(2, 120);
  assert.match(expr, /let left = 2/);
  assert.match(expr, /requestAnimationFrame/);
  assert.match(expr, /120/);
});

test("BFCache ref preservation archives and restores refsValid with updated epoch", () => {
  resetSnapshotRegistry();
  clearBfcacheSnapshots();
  const key = "chat:1:tab:9";
  const refs = new Map([
    ["e1", { backendNodeId: 42, role: "button", name: "Next", documentEpoch: 1 }],
  ]);
  archiveSnapshotForBfcache(key, "https://example.com/list", 1, "snap-list", refs);
  const restored = restoreBfcacheSnapshot(key, "https://example.com/list", 3);
  assert.ok(restored);
  assert.equal(restored.refsValid, true);
  assert.equal(restored.snapshotId, "snap-list");
  assert.equal(restored.refs.get("e1")?.documentEpoch, 3);
  assert.equal(isSnapshotValid(key, "snap-list"), true);
  assert.equal(snapshotRefMap("snap-list")?.get("e1")?.backendNodeId, 42);

  for (let i = 0; i < MAX_BFCACHE_SNAPSHOTS + 3; i++) {
    archiveSnapshotForBfcache(
      key,
      `https://example.com/p/${i}`,
      i,
      `snap-${i}`,
      new Map([["e1", { backendNodeId: i, role: "link", name: `P${i}`, documentEpoch: i }]]),
    );
  }
  assert.equal(restoreBfcacheSnapshot(key, "https://example.com/p/0", 99), undefined);
  assert.ok(restoreBfcacheSnapshot(key, `https://example.com/p/${MAX_BFCACHE_SNAPSHOTS + 2}`, 99));
});

test("tab keepalive modes apply lifecycle state and hold debugger appropriately", async () => {
  assert.equal(parseTabKeepMode("LIVE"), "live");
  assert.equal(parseTabKeepMode("throttled"), "throttled");
  assert.equal(parseTabKeepMode("frozen"), "frozen");
  assert.throws(() => parseTabKeepMode("bogus"), /INVALID_INPUT/);

  const calls = [];
  const ports = {
    setLifecycleState: async (tabId, state) => calls.push(["lifecycle", tabId, state]),
    holdDebugger: (tabId, hold) => calls.push(["hold", tabId, hold]),
  };

  const live = await setTabKeepMode(7, "live", ports);
  assert.equal(live.lifecycleState, "active");
  assert.equal(getTabKeepMode(7), "live");

  await reapplyTabKeepMode(7, ports);

  const throttled = await setTabKeepMode(7, "throttled", ports);
  assert.equal(throttled.mode, "throttled");
  assert.equal(getTabKeepMode(7), "throttled");

  const frozen = await setTabKeepMode(7, "frozen", ports);
  assert.equal(frozen.lifecycleState, "frozen");
  assert.equal(getTabKeepMode(7), "frozen");

  forgetTabKeepMode(7);
  assert.equal(getTabKeepMode(7), "throttled");

  assert.deepEqual(calls, [
    ["hold", 7, true],
    ["lifecycle", 7, "active"],
    ["hold", 7, true],
    ["lifecycle", 7, "active"],
    ["hold", 7, false],
    ["hold", 7, false],
    ["lifecycle", 7, "frozen"],
  ]);
});

test("G11: modal-scope traverses open shadow-root hosts and childIds; OOPIF hit-test sync expression", () => {
  const shadowAx = [
    { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["bg", "host"] },
    { nodeId: "bg", parentId: "root", role: { value: "button" }, name: { value: "Background" } },
    {
      nodeId: "host",
      parentId: "root",
      ignored: true,
      role: { value: "none" },
      shadowRoot: { nodeId: "sr" },
    },
    { nodeId: "sr", ignored: true, role: { value: "none" }, childIds: ["dlg"] },
    {
      nodeId: "dlg",
      role: { value: "dialog" },
      properties: [{ name: "modal", value: { value: true } }],
      childIds: ["ok"],
    },
    { nodeId: "ok", role: { value: "button" }, name: { value: "Accept" } },
  ];
  const scoped = scopeAxToTopModal(shadowAx);
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.modal?.nodeId, "dlg");
  assert.deepEqual(
    scoped.nodes.map((n) => n.nodeId),
    ["dlg", "ok"],
  );

  // Dialog inside an inert ancestor stays unreachable
  const inertAx = [
    {
      nodeId: "wrap",
      role: { value: "none" },
      properties: [{ name: "inert", value: { value: true } }],
    },
    {
      nodeId: "dlg",
      parentId: "wrap",
      role: { value: "dialog" },
      properties: [{ name: "modal", value: { value: true } }],
    },
    { nodeId: "ok", parentId: "dlg", role: { value: "button" }, name: { value: "No" } },
  ];
  assert.equal(scopeAxToTopModal(inertAx).scoped, false);

  const syncExpr = oopifHitTestSyncExpression(120);
  assert.match(syncExpr, /getBoundingClientRect/);
  assert.match(syncExpr, /requestAnimationFrame/);
  assert.match(syncExpr, /120/);
});
