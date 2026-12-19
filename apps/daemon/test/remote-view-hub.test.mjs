// Remote-view hub: fenced input, one writer, popup handling, durable exclusive human lease
// across disconnect/idle/daemon restart, explicit handback with target/state recheck, and
// read-only scope. The CDP channel is faked; assertions stay at the relay boundary.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HandoffPauseGate } from "../dist/tab-handoff-state.js";
import { RemoteViewLeaseStore } from "../dist/remote-view-lease.js";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import {
  CLIENT,
  target,
  targetKey,
  wait,
  fakeChannel,
  fakeViewer,
  makeHub,
} from "./remote-view-helpers.mjs";

function lastState(viewer) {
  return [...viewer.messages].reverse().find((message) => message.type === "state");
}

function fenced(hub, viewer, seq, body) {
  const state = lastState(viewer);
  return JSON.stringify({
    ...body,
    seq,
    epoch: hub.epoch,
    targetGen: state.targetGen,
    viewportGen: state.viewportGen,
  });
}

async function waitFor(predicate, label, timeout = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function runFencing({ hub, cdp, viewer, created }) {
  // Fencing is mandatory and rejects stale epoch/target/viewport/sequence before any input.
  const before = cdp.commands.length;
  hub.handleViewerMessage(created.sessionId, JSON.stringify({ type: "takeover" }));
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({ type: "mouse", action: "down", fx: 0.5, fy: 0.5, seq: 1 }),
  );
  const state = lastState(viewer);
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "mouse",
      action: "down",
      fx: 0.5,
      fy: 0.5,
      seq: 1,
      epoch: "wrong-epoch",
      targetGen: state.targetGen,
      viewportGen: state.viewportGen,
    }),
  );
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "mouse",
      action: "down",
      fx: 0.5,
      fy: 0.5,
      seq: 1,
      epoch: hub.epoch,
      targetGen: state.targetGen + 5,
      viewportGen: state.viewportGen,
    }),
  );
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "mouse",
      action: "down",
      fx: 0.5,
      fy: 0.5,
      seq: 1,
      epoch: hub.epoch,
      targetGen: state.targetGen,
      viewportGen: state.viewportGen + 5,
    }),
  );
  assert.equal(cdp.commands.length, before, "unfenced/stale input never reaches the tab");
  for (const message of ["fencing required", "stale epoch", "stale target", "stale viewport"])
    assert.ok(viewer.messages.some((item) => item.type === "error" && item.message === message));

  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 1, { type: "mouse", action: "click", fx: 0.25, fy: 0.5 }),
  );
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 2, { type: "key", action: "down", key: "a", text: "SECRET_KEY" }),
  );
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 3, { type: "paste", text: "SECRET_PASTE" }),
  );
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 4, { type: "mouse", action: "wheel", fx: 0.5, fy: 0.5, deltaY: 120 }),
  );
  const routed = cdp.commands.slice(before);
  assert.equal(routed[0][0], "Input.dispatchMouseEvent");
  assert.equal(routed[0][1].type, "mousePressed");
  assert.equal(routed[1][0], "Input.dispatchMouseEvent");
  assert.equal(routed[1][1].type, "mouseReleased");
  assert.equal(routed[2][0], "Input.dispatchKeyEvent");
  assert.equal(routed[2][1].text, "SECRET_KEY");
  assert.equal(routed[3][0], "Input.insertText");
  assert.equal(routed[3][1].text, "SECRET_PASTE");
  assert.equal(routed[4][0], "Input.dispatchMouseEvent");
  assert.equal(routed[4][1].type, "mouseWheel");

  // Replaying the same sequence never replays a non-idempotent click.
  const replayStart = cdp.commands.length;
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 1, { type: "mouse", action: "click", fx: 0.25, fy: 0.5 }),
  );
  assert.equal(cdp.commands.length, replayStart, "duplicate sequence is rejected");
  assert.ok(viewer.messages.some((item) => item.message === "stale input"));
}

async function runNavigation({ hub, cdp, viewer, created }) {
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 5, { type: "nav", action: "goto", url: "https://example.com/login" }),
  );
  await waitFor(
    () =>
      cdp.commands.some(
        ([method, params]) =>
          method === "Page.navigate" && params.url === "https://example.com/login",
      ),
    "navigation",
  );
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 6, { type: "nav", action: "goto", url: "javascript:alert(1)" }),
  );
  await wait(5);
  assert.ok(
    viewer.messages.some((item) => item.type === "error" && /http or https/.test(item.message)),
  );
  assert.ok(
    !cdp.commands.some(
      ([method, params]) => method === "Page.navigate" && params.url.startsWith("javascript"),
    ),
  );

  cdp.handlers.set("Page.getNavigationHistory", () => ({
    currentIndex: 1,
    entries: [
      { id: 101, url: "https://example.com/a", title: "A" },
      { id: 102, url: "https://example.com/b", title: "B" },
    ],
  }));
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 7, { type: "nav", action: "back" }),
  );
  await waitFor(
    () =>
      cdp.commands.some(
        ([method, params]) => method === "Page.navigateToHistoryEntry" && params.entryId === 101,
      ),
    "history back",
  );
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 8, { type: "nav", action: "reload" }),
  );
  await waitFor(() => cdp.commands.some(([method]) => method === "Page.reload"), "reload");
}

async function runFrames({ hub, cdp, viewer, created, tabs }) {
  // Frames carry epoch/generations and are ACKed; frames from another tab (OAuth popup) are ignored.
  const frameBefore = viewer.messages.filter((item) => item.type === "frame").length;
  cdp.emit(
    CLIENT,
    11,
    "Page.screencastFrame",
    {
      data: "FRAME_SECRET_DATA",
      sessionId: 77,
      metadata: { deviceWidth: 1000, deviceHeight: 500, deviceScaleFactor: 1 },
    },
    undefined,
  );
  const frame = viewer.messages.find((item) => item.type === "frame");
  assert.equal(frame.data, "FRAME_SECRET_DATA");
  assert.equal(frame.epoch, hub.epoch);
  assert.equal(frame.targetGen, lastState(viewer).targetGen);
  assert.equal(typeof frame.frameSeq, "number");
  assert.ok(
    cdp.commands.some(
      ([method, params]) => method === "Page.screencastFrameAck" && params.sessionId === 77,
    ),
  );
  tabs.push({
    tabId: 13,
    title: "OAuth popup",
    url: "https://accounts.example/oauth",
    active: false,
    browser: CLIENT,
  });
  cdp.emit(
    CLIENT,
    13,
    "Page.screencastFrame",
    { data: "POPUP_FRAME", sessionId: 78, metadata: { deviceWidth: 800, deviceHeight: 600 } },
    undefined,
  );
  assert.equal(
    viewer.messages.filter((item) => item.type === "frame").length,
    frameBefore + 1,
    "popup frames do not auto-follow",
  );
  assert.equal(
    lastState(viewer).tabs.some((tab) => tab.tabId === 13),
    true,
    "popup is listed for explicit switch",
  );

  // Explicit switch to the OAuth popup bumps target generation and fences stale input.
  const oldState = lastState(viewer);
  hub.handleViewerMessage(
    created.sessionId,
    fenced(hub, viewer, 9, { type: "tab", action: "switch", tabId: 13 }),
  );
  await waitFor(() => lastState(viewer)?.tabId === 13, "popup switch");
  assert.ok(lastState(viewer).targetGen > oldState.targetGen);
  assert.ok(cdp.sent.some(([kind, tabId]) => kind === "release" && tabId === 11));
  assert.ok(cdp.sent.some(([kind, tabId]) => kind === "bind" && tabId === 13));
  const switchStart = cdp.commands.length;
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "mouse",
      action: "down",
      fx: 0.5,
      fy: 0.5,
      seq: 10,
      epoch: hub.epoch,
      targetGen: oldState.targetGen,
      viewportGen: oldState.viewportGen,
    }),
  );
  assert.equal(cdp.commands.length, switchStart, "old target generation input is rejected");
  assert.ok(viewer.messages.some((item) => item.message === "stale target"));
}

async function runTakeover({ hub, gate, logs, tabs, drainCalls, viewer, created }) {
  // Takeover pauses only the affected tab, drains in-flight work, persists the lease.
  hub.handleViewerMessage(created.sessionId, fenced(hub, viewer, 11, { type: "takeover" }));
  await waitFor(
    () => lastState(viewer)?.mode === "user" && !lastState(viewer).draining,
    "takeover",
  );
  assert.equal(gate.isPaused(targetKey(13)), true);
  assert.equal(gate.isPaused(targetKey(11)), false, "sibling tab in the profile stays runnable");
  assert.equal(gate.isPaused(targetKey(12)), false);
  assert.equal(drainCalls.length, 1);
  assert.equal(hub.listLeases().length, 1);
  assert.equal(hub.listLeases()[0].pausedKeys.length, 1);

  // Handback rechecks the target and state; a changed URL refuses handback and keeps the lease.
  tabs.find((tab) => tab.tabId === 13).url = "https://evil.example/phish";
  hub.handleViewerMessage(created.sessionId, fenced(hub, viewer, 12, { type: "handback" }));
  await waitFor(
    () => viewer.messages.some((item) => item.message === "handback recheck failed"),
    "refused handback",
  );
  assert.equal(gate.isPaused(targetKey(13)), true, "lease stays held after failed recheck");
  assert.equal(hub.listLeases().length, 1);
  tabs.find((tab) => tab.tabId === 13).url = "https://accounts.example/oauth";
  hub.handleViewerMessage(created.sessionId, fenced(hub, viewer, 13, { type: "handback" }));
  await waitFor(() => lastState(viewer)?.mode === "agent" && !lastState(viewer).paused, "handback");
  assert.equal(gate.isPaused(targetKey(13)), false);
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.equal(gate.isPaused(targetKey(12)), false);
  assert.equal(hub.listLeases().length, 0);

  const joined = logs.join("\n");
  for (const secret of [
    "primary-bearer-secret-0123456789",
    created.token,
    "SECRET_KEY",
    "SECRET_PASTE",
    "FRAME_SECRET_DATA",
    "POPUP_FRAME",
  ])
    assert.equal(joined.includes(secret), false, `log leaked ${secret}`);
}

async function runLeaseRestart({ leaseFile, first, principal, created, viewer }) {
  // Socket loss keeps the live lease, permits only the owning unexpired session to reconnect,
  // and fences the old socket/target generation before it can send more input.
  first.hub.viewerDisconnected(created.sessionId, viewer);
  assert.ok(first.hub.verifySessionToken(created.token));
  const replacement = fakeViewer();
  await first.hub.attachViewer(created.sessionId, created.token, replacement);
  const before = first.cdp.commands.length;
  first.hub.handleViewerMessage(
    created.sessionId,
    fenced(first.hub, replacement, 1, { type: "paste", text: "stale writer" }),
    viewer,
  );
  assert.equal(first.cdp.commands.length, before);
  assert.equal(lastState(replacement)?.mode, "user");
  first.hub.close();
  assert.equal(first.hub.verifySessionToken(created.token), undefined);
  assert.equal(first.gate.isPaused(targetKey(11)), true, "disconnect does not resume the agent");
  assert.equal(first.gate.isPaused(targetKey(12)), false);
  assert.equal(first.hub.listLeases().length, 1);
  assert.equal(JSON.parse(readFileSync(leaseFile, "utf8")).length, 1);

  // A new hub on the same file (daemon restart) restores the pause before any session exists.
  const secondGate = new HandoffPauseGate();
  let failResolve = false;
  const second = makeHub({
    gate: secondGate,
    leaseStore: new RemoteViewLeaseStore(leaseFile),
    resolveTarget: async (tabId) => {
      if (failResolve) throw new Error("TARGET_LOST");
      return {
        target: {
          clientInstanceId: CLIENT,
          browserRunId: "22222222-2222-4222-8222-222222222222",
          tabId,
          tabIncarnation: "33333333-3333-4333-8333-333333333333",
        },
        chatId: "chat-1",
        title: "Mail",
      };
    },
  });
  assert.equal(secondGate.isPaused(targetKey(11)), true, "restart keeps the tab paused");
  assert.equal(secondGate.isPaused(targetKey(12)), false);
  await assert.rejects(
    second.hub.createSession({
      principal: { ...principal, subject: "another owner" },
      tabId: 11,
    }),
    /different human lease/,
  );
  const restored = await second.hub.createSession({ principal, tabId: 11 });
  assert.equal(restored.mode, "user", "reconnecting to a leased tab starts in user mode");
  assert.equal(restored.leaseHeld, true);
  const secondViewer = fakeViewer();
  await second.hub.attachViewer(restored.sessionId, restored.token, secondViewer);
  failResolve = true;
  second.hub.handleViewerMessage(
    restored.sessionId,
    fenced(second.hub, secondViewer, 1, { type: "handback" }),
  );
  await waitFor(
    () => secondViewer.messages.some((item) => item.message === "handback recheck failed"),
    "recheck failure",
  );
  assert.equal(secondGate.isPaused(targetKey(11)), true, "failed target recheck keeps the lease");
  failResolve = false;
  second.hub.handleViewerMessage(
    restored.sessionId,
    fenced(second.hub, secondViewer, 2, { type: "handback" }),
  );
  await waitFor(() => lastState(secondViewer)?.mode === "agent", "explicit handback");
  assert.equal(secondGate.isPaused(targetKey(11)), false);
  assert.equal(secondGate.isPaused(targetKey(12)), false);
  assert.equal(second.hub.listLeases().length, 0);
  assert.deepEqual(JSON.parse(readFileSync(leaseFile, "utf8")), []);
}

async function runIdleLease({ leaseFile }) {
  // Idle auto-lock also holds the lease; only explicit handback after reconnect resumes.
  const idle = makeHub({ leaseStore: new RemoteViewLeaseStore(leaseFile) });
  const idlePrincipal = idle.hub.authenticateBearer("primary-bearer-secret-0123456789");
  const idleSession = await idle.hub.createSession({ principal: idlePrincipal, tabId: 11 });
  const idleViewer = fakeViewer();
  await idle.hub.attachViewer(idleSession.sessionId, idleSession.token, idleViewer);
  idle.hub.handleViewerMessage(
    idleSession.sessionId,
    fenced(idle.hub, idleViewer, 1, { type: "takeover" }),
  );
  await waitFor(
    () => lastState(idleViewer)?.mode === "user" && !lastState(idleViewer).draining,
    "idle takeover",
  );
  idle.clock.advance(5_001);
  assert.deepEqual(idle.hub.sweep(), [idleSession.sessionId]);
  assert.equal(idle.gate.isPaused(targetKey(11)), true, "idle lock holds the human lease");
  assert.equal(idle.hub.listLeases().length, 1);
  assert.equal(idleViewer.state.closed?.code, 4001);
  assert.ok(
    idleViewer.messages.some(
      (item) => item.type === "state" && item.state === "locked" && item.reason === "idle",
    ),
  );
}

test("hub: fencing, one writer, popup tab, takeover lease, drain, handback recheck and frames", async () => {
  const { hub, cdp, gate, logs, tabs, drainCalls } = makeHub();
  const principal = hub.authenticateBearer("primary-bearer-secret-0123456789");
  assert.ok(principal);
  const created = await hub.createSession({ principal, tabId: 11 });
  assert.equal(created.tabId, 11);
  assert.ok(created.token.startsWith("rv1."));
  assert.equal(created.epoch, hub.epoch);
  assert.equal(created.leaseHeld, false);
  assert.equal(hub.verifySessionToken(created.token)?.session.tabId, 11);
  assert.equal(hub.verifySessionToken(`${created.token}x`), undefined);

  const viewer = fakeViewer();
  await hub.attachViewer(created.sessionId, created.token, viewer);
  await assert.rejects(hub.attachViewer(created.sessionId, created.token, fakeViewer()), {
    message: /already connected/,
  });
  assert.equal(hub.hasOpenViewer(created.sessionId), true);
  assert.ok(cdp.commands.some(([method]) => method === "Page.startScreencast"));
  assert.ok(cdp.sent.some(([kind, tabId]) => kind === "bind" && tabId === 11));

  await runFencing({ hub, cdp, viewer, created });
  await runNavigation({ hub, cdp, viewer, created });
  await runFrames({ hub, cdp, viewer, created, tabs });
  await runTakeover({ hub, gate, logs, tabs, drainCalls, viewer, created });
});
test("hub: lease survives disconnect, idle, expiry and daemon restart; handback needs recheck", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graft-rv-lease-"));
  const leaseFile = join(directory, "remote-view-leases.json");
  try {
    const first = makeHub({ leaseStore: new RemoteViewLeaseStore(leaseFile) });
    const principal = first.hub.authenticateBearer("primary-bearer-secret-0123456789");
    const created = await first.hub.createSession({ principal, tabId: 11 });
    const viewer = fakeViewer();
    await first.hub.attachViewer(created.sessionId, created.token, viewer);
    first.hub.handleViewerMessage(
      created.sessionId,
      fenced(first.hub, viewer, 1, { type: "takeover" }),
    );
    await waitFor(
      () => lastState(viewer)?.mode === "user" && !lastState(viewer).draining,
      "takeover",
    );
    assert.equal(statSync(leaseFile).mode & 0o777, 0o600, "lease file is owner-only");
    const stored = JSON.parse(readFileSync(leaseFile, "utf8"));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].tabId, 11);
    assert.equal(JSON.stringify(stored).includes(created.token), false);
    assert.equal(JSON.stringify(stored).includes("primary-bearer-secret"), false);

    await runLeaseRestart({ leaseFile, first, principal, created, viewer });
    await runIdleLease({ leaseFile });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("hub: read-only scope views frames but cannot control; second session on a tab is refused", async () => {
  const { hub, cdp, gate } = makeHub();
  const read = hub.authenticateBearer("readonly-bearer-secret-0123456789");
  const readSession = await hub.createSession({ principal: read, tabId: 11 });
  await assert.rejects(hub.createSession({ principal: read, tabId: 11 }), {
    message: /already has a remote-view session/,
  });
  const viewer = fakeViewer();
  await hub.attachViewer(readSession.sessionId, readSession.token, viewer);
  const before = cdp.commands.length;
  hub.handleViewerMessage(
    readSession.sessionId,
    fenced(hub, viewer, 1, { type: "mouse", action: "down", fx: 0.5, fy: 0.5 }),
  );
  hub.handleViewerMessage(readSession.sessionId, fenced(hub, viewer, 2, { type: "takeover" }));
  assert.equal(cdp.commands.length, before, "view-only token sends no input or control");
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.ok(
    viewer.messages.some((item) => item.type === "error" && item.message === "control required"),
  );
  hub.lockSession(readSession.sessionId, "revoked");
  assert.equal(viewer.state.closed?.code, 4001);
  assert.equal(hub.verifySessionToken(readSession.token), undefined);
});

test("relay and authenticated viewer share an exact-target reservation without pausing other tabs", async () => {
  const cdp = fakeChannel();
  const relay = new TabHandoffHub({
    cdp,
    resolveTarget: async (tabId) => ({ target: target(tabId), chatId: "same profile" }),
  });
  const { hub, gate } = makeHub({ cdp, gate: relay.gate });
  const principal = hub.authenticateBearer("primary-bearer-secret-0123456789");
  try {
    const authenticated = await hub.createSession({ principal, tabId: 11 });
    await assert.rejects(relay.start({ tabId: 11 }), /already has an active remote viewer/);
    assert.equal(gate.isPaused(targetKey(11)), false, "refused relay never leaves a stray pause");

    assert.equal(hub.revokeSession(authenticated.sessionId), true);
    const held = await relay.start({ tabId: 11 });
    await assert.rejects(hub.createSession({ principal, tabId: 11 }), /busy/);
    assert.equal(gate.isPaused(targetKey(11)), true);
    const otherOrigin = await hub.createSession({ principal, tabId: 12 });
    assert.equal(otherOrigin.tabId, 12);
    assert.equal(await gate.waitResumed(targetKey(12), 5), true);
    assert.equal(relay.stop(held.id), true, "the unspent relay can release its reservation");
    assert.equal(gate.isPaused(targetKey(11)), false);
  } finally {
    hub.close();
    await relay.closeAll();
  }
});
