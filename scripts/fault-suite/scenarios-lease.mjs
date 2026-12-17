/* eslint-disable max-lines-per-function -- one independent fault-suite scenario/helper per function */
// Lease, crash, network-drop, viewport/IME and restart scenarios for the remote browser. The
// human lease is exercised across real server restarts through its durable file; the browser and
// CDP layer are faked so the suite runs deterministically without Chrome.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { handleCoreTabReceive } from "../../apps/daemon/dist/remote-tab-send.js";
import {
  PROFILE_A,
  TOKEN_A,
  establishSession,
  fenced,
  makeConfig,
  makeTabs,
  openSocket,
  startFixture,
  targetKey,
  wait,
  waitFor,
  waitForMessage,
} from "./helpers.mjs";

function inputFires(commands) {
  return commands.filter((entry) => entry.kind === "fire" && /Input\./.test(entry.method));
}

async function scenarioBackgroundAgentWork() {
  const fixture = await startFixture({
    config: makeConfig({ drainMs: 500 }),
    drain: async () => {
      await wait(120);
    },
  });
  try {
    const session = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    const { socket, messages } = await openSocket(fixture.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "background state");
    socket.send(fenced(state, 1, { type: "takeover" }));
    let draining;
    await waitFor(() => {
      draining = fixture.server.hub.stateForSession(session.created.sessionId);
      return Boolean(draining?.draining);
    }, "session enters draining");
    socket.send(fenced(draining, 2, { type: "mouse", action: "click", fx: 0.3, fy: 0.3 }));
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /agent work is draining/.test(m.message),
      "input blocked while draining",
    );
    assert.equal(inputFires(fixture.cdp.commands).length, 0, "no input while agent work drains");
    await waitForMessage(
      messages,
      (m) => m.type === "state" && m.mode === "user" && m.draining === false,
      "takeover after drain",
    );
    assert.equal(fixture.drainCalls.length, 1, "agent drain hook called once");
    const key = targetKey(fixture.tabs[0]);
    const sibling = targetKey(fixture.tabs[1]);
    assert.equal(fixture.gate.isPaused(key), true);
    assert.equal(fixture.gate.isPaused(sibling), false, "other tabs stay runnable");
    const held = fixture.gate.waitResumed(key, 60);
    assert.equal(await held, false, "agent dispatch stays held while the human owns the tab");

    socket.close();
    await waitFor(
      () => fixture.server.hub.listSessions().length === 0,
      "disconnect locked session",
    );
    assert.equal(fixture.gate.isPaused(key), true, "disconnect keeps the durable lease");
    assert.equal(fixture.server.hub.listLeases().length, 1);

    const resumedSession = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    assert.equal(resumedSession.created.mode, "user");
    assert.equal(resumedSession.created.leaseHeld, true);
    const next = await openSocket(fixture.server, resumedSession.sessionCookie);
    const nextState = await waitForMessage(next.messages, (m) => m.type === "state", "lease state");
    next.socket.send(fenced(nextState, 1, { type: "handback" }));
    await waitForMessage(
      next.messages,
      (m) => m.type === "state" && m.mode === "agent" && m.paused === false,
      "explicit handback",
    );
    assert.equal(fixture.gate.isPaused(key), false);
    assert.equal(fixture.gate.isPaused(sibling), false);
    assert.equal(
      await fixture.gate.waitResumed(key, 40),
      true,
      "agent resumes only after handback",
    );
    next.socket.close();
  } finally {
    await fixture.close();
  }
}

async function scenarioCrashDuringSignIn() {
  const directory = await mkdtemp(join(tmpdir(), "graft-crash-signin-"));
  try {
    const first = await startFixture({ directory });
    const session = await establishSession(first.server, TOKEN_A, { tabId: 11 });
    const { socket, messages } = await openSocket(first.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "crash state");
    socket.send(fenced(state, 1, { type: "takeover" }));
    await waitForMessage(
      messages,
      (m) => m.type === "state" && m.mode === "user" && m.draining === false,
      "lease during sign-in",
    );
    socket.close();
    await first.close({ keepDirectory: true });
    const leasePath = join(directory, "remote-view-leases.json");
    const leaseText = await readFile(leasePath, "utf8");
    assert.ok(!leaseText.includes(TOKEN_A), "lease file must not contain bearer tokens");
    assert.equal((await stat(leasePath)).mode & 0o777, 0o600);

    const changedTabs = makeTabs().map((tab) =>
      tab.tabId === 11 && tab.browser === PROFILE_A
        ? { ...tab, url: "https://a.example/dashboard", title: "Signed in" }
        : tab,
    );
    const second = await startFixture({ directory, tabs: changedTabs });
    try {
      const key = targetKey(changedTabs[0]);
      const sibling = targetKey(changedTabs[1]);
      assert.equal(second.gate.isPaused(key), true, "restart re-pauses the persisted lease");
      assert.equal(second.gate.isPaused(sibling), false);
      const restored = await establishSession(second.server, TOKEN_A, { tabId: 11 });
      assert.equal(restored.status, 200);
      assert.equal(restored.created.mode, "user");
      assert.equal(restored.created.leaseHeld, true);
      const next = await openSocket(second.server, restored.sessionCookie);
      const nextState = await waitForMessage(
        next.messages,
        (m) => m.type === "state",
        "restored state",
      );
      next.socket.send(fenced(nextState, 1, { type: "handback" }));
      await waitForMessage(
        next.messages,
        (m) => m.type === "error" && /handback recheck failed/.test(m.message),
        "changed URL blocks handback",
      );
      assert.equal(second.gate.isPaused(key), true, "no silent resume after URL change");
      assert.equal(second.gate.isPaused(sibling), false);
      changedTabs[0].url = "https://a.example/login";
      next.socket.send(fenced(nextState, 2, { type: "handback" }));
      await waitForMessage(
        next.messages,
        (m) => m.type === "state" && m.mode === "agent" && m.paused === false,
        "matching target handback",
      );
      assert.equal(second.gate.isPaused(key), false);
      next.socket.close();
    } finally {
      await second.close({ keepDirectory: true });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function scenarioNetworkDrop30s() {
  const directory = await mkdtemp(join(tmpdir(), "graft-drop30-"));
  const fixture = await startFixture({
    directory,
    config: makeConfig({ idleTimeoutMs: 10_000 }),
  });
  try {
    const session = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    const { socket, messages } = await openSocket(fixture.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "drop state");
    socket.send(fenced(state, 1, { type: "takeover" }));
    await waitForMessage(
      messages,
      (m) => m.type === "state" && m.mode === "user" && m.draining === false,
      "lease before drop",
    );
    const key = targetKey(fixture.tabs[0]);
    socket.terminate();
    await waitFor(
      () => fixture.server.hub.listSessions().length === 0,
      "viewer drop locked session",
    );
    fixture.server.hub.browserDisconnected(PROFILE_A);
    fixture.clock.advance(30_000);
    fixture.server.hub.sweep();
    await wait(20);
    fixture.server.hub.browserReconnected(PROFILE_A);
    assert.equal(fixture.server.hub.listSessions().length, 0, "no session silently resumes");
    assert.equal(fixture.server.hub.listLeases().length, 1, "lease survives a 30 s drop");
    assert.equal(fixture.gate.isPaused(key), true, "agent stays paused across the drop");
    const leaseText = await readFile(join(directory, "remote-view-leases.json"), "utf8");
    assert.ok(!leaseText.includes(TOKEN_A));
    const rejoin = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    assert.equal(rejoin.status, 200);
    assert.equal(rejoin.created.mode, "user");
    assert.equal(rejoin.created.leaseHeld, true);
  } finally {
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function scenarioRotationAndIme() {
  const fixture = await startFixture();
  try {
    const session = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
    const { socket, messages } = await openSocket(fixture.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "rotate state");
    const before = state.viewportGen;
    fixture.cdp.emit(
      PROFILE_A,
      11,
      "Page.screencastFrame",
      {
        data: Buffer.from("rotated-frame").toString("base64"),
        metadata: { deviceWidth: 390, deviceHeight: 844, deviceScaleFactor: 3 },
        sessionId: "frame-session",
      },
      "frame-session",
    );
    const rotated = await waitForMessage(
      messages,
      (m) => m.type === "state" && m.viewportGen > before,
      "rotation viewport generation",
    );
    assert.notEqual(rotated.viewportGen, before);
    socket.send(fenced(state, 1, { type: "mouse", action: "click", fx: 0.5, fy: 0.5 }));
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /stale viewport/.test(m.message),
      "stale viewport input refused",
    );
    assert.equal(inputFires(fixture.cdp.commands).length, 0, "stale rotation input not dispatched");

    const text = "東京 ✍️ café";
    socket.send(fenced(rotated, 2, { type: "text", text }));
    await waitFor(() => inputFires(fixture.cdp.commands).length === 1, "IME insertText dispatched");
    const insert = inputFires(fixture.cdp.commands)[0];
    assert.equal(insert.method, "Input.insertText");
    assert.equal(insert.params.text, text, "unicode / IME text survives mapping");
    assert.equal(insert.target.tabId, 11);

    const tooLarge = "x".repeat(9000);
    socket.send(fenced(rotated, 3, { type: "text", text: tooLarge }));
    const error = await waitForMessage(
      messages,
      (m) => m.type === "error" && /paste text is too large/.test(m.message),
      "oversized text refused",
    );
    assert.ok(!error.message.includes("xxxx"), "errors never echo input text");
    assert.equal(inputFires(fixture.cdp.commands).length, 1);
    socket.close();
  } finally {
    await fixture.close();
  }
}

async function scenarioRestartAfterFormSubmit() {
  const directory = await mkdtemp(join(tmpdir(), "graft-restart-submit-"));
  try {
    const first = await startFixture({ directory });
    const session = await establishSession(first.server, TOKEN_A, { tabId: 11 });
    const { socket, messages } = await openSocket(first.server, session.sessionCookie);
    const state = await waitForMessage(messages, (m) => m.type === "state", "submit state");
    socket.send(fenced(state, 1, { type: "takeover" }));
    const taken = await waitForMessage(
      messages,
      (m) => m.type === "state" && m.mode === "user" && m.draining === false,
      "user takeover before submit",
    );
    socket.send(fenced(taken, 2, { type: "mouse", action: "click", fx: 0.4, fy: 0.7 }));
    await waitFor(
      () => inputFires(first.cdp.commands).length === 2,
      "form submit pressed/released",
    );
    const oldFence = fenced(taken, 2, {
      type: "mouse",
      action: "click",
      fx: 0.4,
      fy: 0.7,
    });
    const firstEpoch = taken.epoch;
    socket.close();
    await first.close({ keepDirectory: true });

    const second = await startFixture({ directory });
    try {
      assert.notEqual(second.server.hub.epoch, firstEpoch, "restart rotates the writer epoch");
      const restored = await establishSession(second.server, TOKEN_A, { tabId: 11 });
      assert.equal(restored.created.mode, "user");
      const next = await openSocket(second.server, restored.sessionCookie);
      const nextState = await waitForMessage(
        next.messages,
        (m) => m.type === "state",
        "new epoch state",
      );
      assert.notEqual(nextState.epoch, firstEpoch);
      next.socket.send(oldFence);
      await waitForMessage(
        next.messages,
        (m) => m.type === "error" && /stale epoch/.test(m.message),
        "old epoch replay refused",
      );
      assert.equal(
        inputFires(second.cdp.commands).length,
        0,
        "an old epoch cannot submit the form a second time after restart",
      );
      next.socket.close();
    } finally {
      await second.close({ keepDirectory: true });
    }

    const inboxDir = join(directory, "receipt-test");
    const cells = [];
    const browser = {
      async execute(_chatId, _toolCallId, input) {
        const code = input?.codeCell?.code ?? "";
        cells.push(code);
        return JSON.stringify({ value: { opened: [true], errors: [] } });
      },
    };
    const request = {
      kind: "core.tab.receive",
      requestId: randomUUID(),
      from: "laptop",
      tabs: [{ url: "https://example.com/form" }],
      sites: [],
    };
    const firstSocket = fakeSocket();
    const secondSocket = fakeSocket();
    handleCoreTabReceive(firstSocket, request, browser, inboxDir);
    await waitFor(() => firstSocket.sent.length > 0, "first receipt");
    handleCoreTabReceive(secondSocket, request, browser, inboxDir);
    await waitFor(() => secondSocket.sent.length > 0, "replayed receipt");
    assert.equal(firstSocket.sent[0].ok, true);
    assert.equal(secondSocket.sent[0].ok, true);
    assert.equal(cells.length, 1, "a retried handoff never opens the duplicate tab after restart");
    await mkdir(join(inboxDir, "remote-inbox"), { recursive: true });
    const pendingId = randomUUID();
    await writeFile(
      join(inboxDir, "remote-inbox", `${pendingId}.receipt.json`),
      JSON.stringify({ state: "pending" }),
    );
    const pendingSocket = fakeSocket();
    handleCoreTabReceive(pendingSocket, { ...request, requestId: pendingId }, browser, inboxDir);
    await waitFor(() => pendingSocket.sent.length > 0, "pending receipt reply");
    assert.equal(pendingSocket.sent[0].ok, false);
    assert.match(pendingSocket.sent[0].error, /OUTCOME_UNKNOWN/);
    assert.equal(cells.length, 1, "crash-mid-open never duplicates the write");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function fakeSocket() {
  return {
    readyState: WebSocket.OPEN,
    sent: [],
    send(text) {
      this.sent.push(JSON.parse(text));
    },
  };
}

export const leaseScenarios = [
  ["background agent work and explicit handback", scenarioBackgroundAgentWork],
  ["crash during sign-in keeps the lease", scenarioCrashDuringSignIn],
  ["30s network drop keeps the lease", scenarioNetworkDrop30s],
  ["rotation, stale viewport and IME text", scenarioRotationAndIme],
  ["daemon restart after form submit", scenarioRestartAfterFormSubmit],
];
