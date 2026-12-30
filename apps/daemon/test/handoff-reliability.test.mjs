// Comprehensive reliability tests for focused hand-off:
// 1. Disconnect / reconnect recovery with deterministic state resync
// 2. Owner / session / tab scoped pause and automatic resumption (zero cross-scope leaks)
// 3. Done wakes EXACTLY ONCE (idempotent transition, single ack, single hook emit)
// 4. Reload, expiry, cancel, and revoke deterministic terminal transitions (fail closed)
// 5. Duplicate & late event rejection (monotonic seq + terminal-state lock)
// 6. Confirmed state before continuing (no optimistic Done/Handback/Revoke in viewer HTML)
// 7. Zero duplicate writes / side effects on repeated teardown or lifecycle signals
// 8. Timeout NEVER implies approval (always reason: "timeout", verificationRequired: true, approved: false)
import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { makeHandoffOutcome } from "../dist/handoff-focus.js";
import { tabHandoffHtml } from "../dist/tab-handoff-html.js";
import { HandoffOutcomeBook } from "../dist/tab-handoff-outcomes.js";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";
import { TabHandoffHub, tabHandoffCall } from "../dist/tab-handoff.js";

function fakeChannel() {
  const handlers = new Set();
  const fired = [];
  let commandImpl;
  return {
    fired,
    handlers,
    setCommandImpl(fn) {
      commandImpl = fn;
    },
    emitFrame(clientId, tabId, data = "AA==") {
      for (const h of handlers) {
        h(clientId, tabId, "Page.screencastFrame", {
          data,
          sessionId: 1,
          metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: Date.now() / 1000 },
        });
      }
    },
    bind() {},
    release() {},
    connected() {
      return true;
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    fire(_target, method, params) {
      fired.push({ method, params });
    },
    async command(target, method, params) {
      if (commandImpl) return commandImpl(target, method, params);
      if (method === "Page.getLayoutMetrics")
        return { layoutViewport: { clientWidth: 1280, clientHeight: 720 } };
      if (method === "Runtime.evaluate")
        return {
          result: {
            value: {
              rect: { x: 300, y: 200, width: 320, height: 180 },
              numeric: true,
            },
          },
        };
      return {};
    },
  };
}

function fakeHook() {
  const events = [];
  return {
    enabled: true,
    events,
    emit(input) {
      events.push({ ...input });
    },
  };
}

const makeResolver =
  (clientInstanceId = "browser-1") =>
  async (tabId) => ({
    target: {
      clientInstanceId,
      browserRunId: "run-1",
      tabId,
      tabIncarnation: `inc-${tabId}`,
    },
    chatId: "chat-1",
    title: `Tab ${tabId}`,
    url: `https://example.com/tab/${tabId}`,
  });

function cookieFromSetCookie(header) {
  return header ? header.split(";")[0] : "";
}

async function openViewerPage(url, cookie) {
  const res = await fetch(url, {
    headers: cookie ? { cookie } : {},
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  return { status: res.status, cookie: cookieFromSetCookie(setCookie), text: await res.text() };
}

function connectWs(url, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace(/^http:/, "ws:"), {
      headers: cookie ? { cookie } : {},
    });
    const messages = [];
    ws.on("message", (data) => {
      try {
        messages.push(JSON.parse(data.toString()));
      } catch {
        // ignore
      }
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timed out");
}

test("HandoffPauseGate enforces owner scoping and monotonic revisions without leaking across tabs", () => {
  const gate = new HandoffPauseGate();
  assert.equal(gate.begin("tab:1", "owner-A"), true);
  assert.equal(gate.revision("tab:1"), 1);
  assert.equal(gate.owner("tab:1"), "owner-A");
  assert.equal(gate.isPausedBy("tab:1", "owner-A"), true);
  assert.equal(gate.isPausedBy("tab:1", "owner-B"), false);

  // Wrong owner cannot mutate or resume tab:1.
  assert.equal(gate.viewerConnected("tab:1", "owner-B"), false);
  assert.equal(gate.viewerDisconnected("tab:1", "owner-B"), false);
  assert.equal(gate.browserDisconnected("tab:1", "owner-B"), false);
  assert.equal(gate.browserReconnected("tab:1", true, "owner-B"), false);
  assert.equal(gate.resume("tab:1", "owner-B"), false);
  assert.equal(gate.state("tab:1"), "awaiting-viewer");
  assert.equal(gate.isPaused("tab:1"), true);

  // Tab:2 is completely isolated from tab:1.
  assert.equal(gate.isPaused("tab:2"), false);
  assert.equal(gate.begin("tab:2", "owner-B"), true);

  // Right owner transitions bump revision monotonically.
  assert.equal(gate.viewerConnected("tab:1", "owner-A"), true);
  assert.equal(gate.revision("tab:1"), 2);
  assert.equal(gate.viewerDisconnected("tab:1", "owner-A"), true);
  assert.equal(gate.revision("tab:1"), 3);
  assert.equal(gate.browserDisconnected("tab:1", "owner-A"), true);
  assert.equal(gate.revision("tab:1"), 4);
  assert.equal(gate.browserReconnected("tab:1", true, "owner-A"), true);
  assert.equal(gate.revision("tab:1"), 5);
  assert.equal(gate.state("tab:1"), "live");

  // Resuming tab:1 does NOT resume tab:2.
  assert.equal(gate.resume("tab:1", "owner-A"), true);
  assert.equal(gate.isPaused("tab:1"), false);
  assert.equal(gate.isPaused("tab:2"), true);
  assert.equal(gate.owner("tab:2"), "owner-B");
});

test("HandoffOutcomeBook wakes waiters EXACTLY ONCE and locks terminal outcome", async () => {
  let now = 5_000;
  const book = new HandoffOutcomeBook(() => now);
  let wakeCountA = 0;
  let wakeCountB = 0;
  const pA = book.wait("sess-1", 2000).then((o) => {
    wakeCountA += 1;
    return o;
  });
  const pB = book.wait("sess-1", 2000).then((o) => {
    wakeCountB += 1;
    return o;
  });

  const first = book.recordTransition("sess-1", "done");
  assert.equal(first.transitioned, true);
  assert.equal(first.outcome.reason, "done");
  assert.equal(first.outcome.revision, 1);
  assert.equal(first.outcome.verificationRequired, true);
  assert.equal(first.outcome.approved, false);

  // Duplicate and late transitions with different reasons MUST be rejected and keep original lock.
  now += 500;
  const dup = book.recordTransition("sess-1", "done");
  const lateTimeout = book.recordTransition("sess-1", "timeout");
  const lateRevoke = book.recordTransition("sess-1", "revoked");
  const lateCancel = book.recordTransition("sess-1", "cancelled");
  for (const attempt of [dup, lateTimeout, lateRevoke, lateCancel]) {
    assert.equal(attempt.transitioned, false);
    assert.deepEqual(attempt.outcome, first.outcome);
  }

  const [oA, oB] = await Promise.all([pA, pB]);
  assert.deepEqual(oA, first.outcome);
  assert.deepEqual(oB, first.outcome);
  assert.equal(wakeCountA, 1);
  assert.equal(wakeCountB, 1);

  // Cancelled outcome never implies approval.
  const cancelled = makeHandoffOutcome("sess-2", "cancelled", now, 2);
  assert.equal(cancelled.verificationRequired, true);
  assert.equal(cancelled.approved, false);
});

test("disconnect/reconnect recovers active handoff and deterministically resyncs state, focus, and frame", async () => {
  const channel = fakeChannel();
  const hook = fakeHook();
  const hub = new TabHandoffHub({
    cdp: channel,
    resolveTarget: makeResolver(),
    reconnectGraceMs: 5_000,
    hook,
  });
  try {
    const handle = await hub.start({
      tabId: 10,
      ownerId: "owner-alpha",
      focus: { selector: "#otp", inputScope: "crop", autoCloseMs: 2000 },
    });
    const page1 = await openViewerPage(handle.url);
    assert.equal(page1.status, 200);
    assert.ok(page1.cookie);

    const conn1 = await connectWs(handle.url, page1.cookie);
    const state1 = await waitFor(() => conn1.messages.find((m) => m.type === "state"));
    assert.equal(state1.state, "live");
    assert.equal(state1.sessionId, handle.id);
    assert.ok(state1.revision >= 2);

    // Emit a frame so lastFrame is cached for reconnect resync.
    channel.emitFrame("browser-1", 10, "RkJBTUU=");
    await waitFor(() => conn1.messages.find((m) => m.type === "frame"));

    // Disconnect viewer socket inside grace window -> session stays alive & paused.
    conn1.ws.close();
    await waitFor(() => hub.list()[0]?.state === "reconnecting");
    assert.equal(hub.list().length, 1);

    // Reconnect with same viewer cookie -> resyncs state (higher revision), focus, and lastFrame.
    const conn2 = await connectWs(handle.url, page1.cookie);
    const state2 = await waitFor(() => conn2.messages.find((m) => m.type === "state"));
    assert.equal(state2.state, "live");
    assert.equal(state2.sessionId, handle.id);
    assert.ok(
      state2.revision > state1.revision,
      "revision advances monotonically across reconnect",
    );
    const focus2 = await waitFor(() => conn2.messages.find((m) => m.type === "focus"));
    assert.equal(focus2.inputScope, "crop");
    const frame2 = await waitFor(() => conn2.messages.find((m) => m.type === "frame"));
    assert.equal(frame2.data, "RkJBTUU=");

    // Browser disconnect + reconnect resyncs cleanly.
    hub.browserDisconnected("browser-1");
    const disc = await waitFor(() =>
      conn2.messages.find((m) => m.type === "state" && m.state === "browser-disconnected"),
    );
    assert.ok(disc.revision > state2.revision);
    hub.browserReconnected("browser-1");
    const liveAgain = await waitFor(() =>
      conn2.messages.find(
        (m) => m.type === "state" && m.state === "live" && m.revision > disc.revision,
      ),
    );
    assert.ok(liveAgain.revision > disc.revision);
    conn2.ws.close();
  } finally {
    await hub.closeAll();
  }
});

test("owner scoping blocks cross-owner stop/cancel/revoke and allows owning caller", async () => {
  const hook = fakeHook();
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: makeResolver(),
    reconnectGraceMs: 0,
    hook,
  });
  try {
    const receipt = await tabHandoffCall(
      { tabHandoff: "start", tabId: 33, ownerId: "agent-A" },
      hub,
    );
    assert.equal(hub.stop(receipt.id, "agent-B"), false);
    const badCancel = await tabHandoffCall(
      { tabHandoff: "cancel", id: receipt.id, ownerId: "agent-B" },
      hub,
    );
    assert.equal(badCancel.cancelled, false);
    assert.equal(badCancel.reason, "owner-mismatch");
    assert.equal(badCancel.approved, false);

    const badRevoke = await tabHandoffCall(
      { tabHandoff: "revoke", id: receipt.id, ownerId: "agent-B" },
      hub,
    );
    assert.equal(badRevoke.revoked, false);
    assert.equal(badRevoke.reason, "owner-mismatch");
    assert.equal(badRevoke.approved, false);
    assert.equal(hub.list().length, 1);

    // Owner A cancels cleanly.
    const okCancel = await tabHandoffCall(
      { tabHandoff: "cancel", id: receipt.id, ownerId: "agent-A" },
      hub,
    );
    assert.equal(okCancel.cancelled, true);
    assert.equal(okCancel.outcome.reason, "cancelled");
    assert.equal(okCancel.verificationRequired, true);
    assert.equal(okCancel.approved, false);
    assert.equal(hub.list().length, 0);

    // Exactly one terminal hook event emitted (never duplicate).
    const terminalHooks = hook.events.filter((e) => e.event !== "handoff.started");
    assert.equal(terminalHooks.length, 1);
    assert.equal(terminalHooks[0].event, "handoff.cancelled");
    assert.equal(terminalHooks[0].reason, "cancelled");
  } finally {
    await hub.closeAll();
  }
});

test("Done wakes exactly once, rejects duplicate/late seq events, and never duplicate-emits", async () => {
  const hook = fakeHook();
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: makeResolver(),
    reconnectGraceMs: 0,
    hook,
  });
  try {
    const handle = await hub.start({ tabId: 44, ownerId: "agent-X" });
    const page = await openViewerPage(handle.url);
    const { ws, messages } = await connectWs(handle.url, page.cookie);
    await waitFor(() => messages.find((m) => m.type === "state"));

    const outcomePromise = hub.waitOutcome(handle.id, 3000, undefined, "agent-X");
    // Send valid seq=2, then duplicate/late seq=2 and seq=1 before sending done seq=3.
    ws.send(JSON.stringify({ type: "mouse", action: "move", fx: 0.5, fy: 0.5, seq: 2 }));
    ws.send(JSON.stringify({ type: "mouse", action: "move", fx: 0.5, fy: 0.5, seq: 2 }));
    ws.send(JSON.stringify({ type: "mouse", action: "move", fx: 0.5, fy: 0.5, seq: 1 }));
    const rejected = await waitFor(() =>
      messages.filter((m) => m.type === "state-rejected").length >= 2
        ? messages.filter((m) => m.type === "state-rejected")
        : null,
    );
    assert.equal(rejected.length, 2);
    assert.equal(rejected[0].reason, "stale-seq");

    // Rapid duplicate Done clicks -> server sends EXACTLY ONE done-ack and emits ONE hook.
    ws.send(JSON.stringify({ type: "done", seq: 3 }));
    ws.send(JSON.stringify({ type: "done", seq: 4 }));
    ws.send(JSON.stringify({ type: "revoke", seq: 5 }));

    const outcome = await outcomePromise;
    assert.equal(outcome.reason, "done");
    assert.equal(outcome.verificationRequired, true);
    assert.equal(outcome.approved, false);

    await waitFor(() => messages.find((m) => m.type === "done-ack"));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(messages.filter((m) => m.type === "done-ack").length, 1);
    assert.equal(messages.filter((m) => m.type === "revoke-ack").length, 0);

    // Subsequent revoke/cancel/sweep calls do not alter outcome or emit duplicate hooks.
    assert.equal(hub.revoke(handle.id, "agent-X").revoked, false);
    assert.equal(hub.cancel(handle.id, "agent-X").cancelled, false);
    assert.deepEqual(hub.sweep(), []);
    assert.deepEqual(hub.getOutcome(handle.id, "agent-X"), outcome);

    const terminalHooks = hook.events.filter((e) => e.event !== "handoff.started");
    assert.equal(terminalHooks.length, 1);
    assert.equal(terminalHooks[0].event, "handoff.done");
    ws.close();
  } finally {
    await hub.closeAll();
  }
});

test("reload works with matching cookie before expiry and fails closed after expiry/revoke/cancel", async () => {
  let now = 1_000_000;
  const hook = fakeHook();
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: makeResolver(),
    now: () => now,
    reconnectGraceMs: 5_000,
    hook,
  });
  try {
    const handle = await hub.start({ tabId: 55, ttlSeconds: 20 });
    const first = await openViewerPage(handle.url);
    assert.equal(first.status, 200);
    assert.ok(first.cookie);

    // Same-browser reload before expiry succeeds.
    const reload = await openViewerPage(handle.url, first.cookie);
    assert.equal(reload.status, 200);

    // Different cookie fails closed with 403.
    const wrong = await openViewerPage(handle.url, "graft_handoff_viewer=wrong");
    assert.equal(wrong.status, 403);

    // Expire BEFORE sweeper runs -> GET fails closed with 410 and records "timeout" (never "closed" or approved!).
    now += 25_000;
    const afterExpiry = await openViewerPage(handle.url, first.cookie);
    assert.equal(afterExpiry.status, 410);
    const outcome = hub.getOutcome(handle.id);
    assert.equal(outcome.reason, "timeout");
    assert.equal(outcome.verificationRequired, true);
    assert.equal(outcome.approved, false);

    const terminalHooks = hook.events.filter((e) => e.event !== "handoff.started");
    assert.equal(terminalHooks.length, 1);
    assert.equal(terminalHooks[0].event, "handoff.expired");
  } finally {
    await hub.closeAll();
  }
});

test("viewer HTML confirms state before ending and guards stale revisions", () => {
  const html = tabHandoffHtml("Security check");
  // Done does NOT optimistically set ended = true before done-ack.
  const doneBlock = html.match(/doneBtn\.addEventListener\("click",[\s\S]*?\}\);/)?.[0] ?? "";
  assert.ok(doneBlock.length > 0);
  assert.doesNotMatch(doneBlock, /ended\s*=\s*true/);
  assert.match(doneBlock, /pendingAction\s*=\s*"done"/);
  assert.match(html, /msg\.type === "done-ack"[\s\S]*?ended = true/);
  assert.match(html, /msg\.type === "revoke-ack"/);
  assert.match(html, /msg\.type === "cancel-ack"/);
  assert.match(html, /function isFreshRevision\(msg\)/);
  assert.match(html, /function flushPendingAction\(\)/);
  assert.match(html, /Math\.max\(clientSeq,\s*msg\.lastClientSeq\)/);
});

test("owner-scoped session fails closed when ownerId is omitted on stop, cancel, revoke, resume, and outcome", async () => {
  const gate = new HandoffPauseGate();
  assert.equal(gate.begin("tab:scoped", "alice"), true);
  assert.equal(gate.viewerConnected("tab:scoped"), false);
  assert.equal(gate.viewerDisconnected("tab:scoped"), false);
  assert.equal(gate.browserDisconnected("tab:scoped"), false);
  assert.equal(gate.browserReconnected("tab:scoped", true), false);
  assert.equal(gate.resume("tab:scoped"), false);
  assert.equal(gate.isPaused("tab:scoped"), true);
  assert.equal(gate.resume("tab:scoped", "alice"), true);
  assert.equal(gate.isPaused("tab:scoped"), false);

  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: makeResolver(),
    reconnectGraceMs: 0,
    hook: fakeHook(),
  });
  try {
    const receipt = await tabHandoffCall({ tabHandoff: "start", tabId: 77, ownerId: "alice" }, hub);
    // Omitted ownerId fails closed on every lifecycle/control method.
    assert.equal(hub.stop(receipt.id), false);
    assert.equal(hub.stop(receipt.id, undefined), false);
    const omittedCancel = await tabHandoffCall({ tabHandoff: "cancel", id: receipt.id }, hub);
    assert.equal(omittedCancel.cancelled, false);
    assert.equal(omittedCancel.reason, "owner-mismatch");
    const omittedRevoke = await tabHandoffCall({ tabHandoff: "revoke", id: receipt.id }, hub);
    assert.equal(omittedRevoke.revoked, false);
    assert.equal(omittedRevoke.reason, "owner-mismatch");
    assert.equal(hub.list().length, 1);

    // Real owner can cancel.
    const okCancel = await tabHandoffCall(
      { tabHandoff: "cancel", id: receipt.id, ownerId: "alice" },
      hub,
    );
    assert.equal(okCancel.cancelled, true);

    // Post-termination outcome lookup also fails closed when ownerId is omitted or wrong.
    assert.equal(hub.getOutcome(receipt.id), undefined);
    assert.equal(hub.getOutcome(receipt.id, "bob"), undefined);
    assert.equal(await tabHandoffCall({ tabHandoff: "outcome", id: receipt.id }, hub), null);
    assert.equal(
      await tabHandoffCall({ tabHandoff: "outcome", id: receipt.id, ownerId: "bob" }, hub),
      null,
    );
    const aliceOutcome = await tabHandoffCall(
      { tabHandoff: "outcome", id: receipt.id, ownerId: "alice" },
      hub,
    );
    assert.equal(aliceOutcome.reason, "cancelled");
    assert.equal(hub.cancel(receipt.id).cancelled, false);
    assert.equal(hub.cancel(receipt.id).reason, "owner-mismatch");
    assert.equal(hub.cancel(receipt.id).outcome, undefined);
  } finally {
    await hub.closeAll();
  }
});

test("viewer reload resyncs lastClientSeq from state payload and preserves outcome.revision", async () => {
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: makeResolver(),
    reconnectGraceMs: 5_000,
    hook: fakeHook(),
  });
  try {
    const handle = await hub.start({ tabId: 88, ownerId: "alice" });
    const page = await openViewerPage(handle.url);
    const conn1 = await connectWs(handle.url, page.cookie);
    const state1 = await waitFor(() => conn1.messages.find((m) => m.type === "state"));
    assert.equal(state1.lastClientSeq, 0);

    // Advance server-side lastClientSeq to 5 before viewer reloads.
    conn1.ws.send(JSON.stringify({ type: "mouse", action: "move", fx: 0.4, fy: 0.4, seq: 5 }));
    await new Promise((r) => setTimeout(r, 30));
    conn1.ws.close();
    await waitFor(() => hub.list()[0]?.state === "reconnecting");

    // Reconnect (simulating viewer reload) -> state payload carries lastClientSeq: 5.
    const conn2 = await connectWs(handle.url, page.cookie);
    const state2 = await waitFor(() => conn2.messages.find((m) => m.type === "state"));
    assert.equal(state2.lastClientSeq, 5);
    assert.ok(state2.revision > 1);

    // Next action using Math.max(0, state2.lastClientSeq) + 1 succeeds without stale-seq.
    let clientSeq = 0;
    clientSeq = Math.max(clientSeq, state2.lastClientSeq);
    conn2.ws.send(JSON.stringify({ type: "done", seq: ++clientSeq }));
    const ack = await waitFor(() => conn2.messages.find((m) => m.type === "done-ack"));
    assert.equal(
      conn2.messages.filter((m) => m.type === "state-rejected").length,
      0,
      "no spurious stale-seq after reload resync",
    );

    // outcome.revision stays consistent with HandoffOutcomeBook (not overwritten by session.revision).
    const outcome = hub.getOutcome(handle.id, "alice");
    assert.equal(ack.revision, outcome.revision);
    assert.equal(outcome.revision, 1);
    assert.ok(ack.sessionRevision > outcome.revision);
    conn2.ws.close();
  } finally {
    await hub.closeAll();
  }
});
