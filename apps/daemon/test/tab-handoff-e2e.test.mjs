// Full-stack hand-off over a real browser socket pair: the fake browser answers DevTools
// commands like the extension does, a viewer drives the tab, agent dispatch pauses while the
// hand-off is open, and Hand Back revokes the link and resumes the held step.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { attachNativeExecutor } from "../dist/native-executor-messages.js";
import { GrantAuthority } from "../dist/grant-authority.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});

function viewerSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("error", reject);
    socket.on("open", () => resolve({ socket, messages }));
  });
}

async function nextMessage(messages, type, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find((m) => m.type === type);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received a ${type} message`);
}

async function createHarness() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const extensionReady = once(server, "connection");
  const extension = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const [browserSocket] = await extensionReady;
  await once(extension, "open");
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  browserSocket.on("message", (data) =>
    service.handleExecutorResult(JSON.parse(data.toString()), browserSocket),
  );
  const tabTarget = target(19);
  inventory.applyFull(
    BrowserInventoryFullSchema.parse({
      kind: "browser.inventory.full",
      clientInstanceId: CLIENT,
      browserRunId: RUN,
      generation: 1,
      windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
      tabs: [
        {
          target: tabTarget,
          windowId: 4,
          index: 0,
          url: "https://example.test/page",
          title: "Page",
          status: "complete",
          active: true,
          pinned: false,
          groupId: -1,
          documentEpoch: 4,
        },
      ],
    }),
  );
  service.connectExecutor(CLIENT, browserSocket);
  const cdpCommands = [];
  const operations = [];
  extension.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.kind === "cdp.command") {
      cdpCommands.push(message);
      extension.send(JSON.stringify({ kind: "cdp.result", id: message.id, result: {} }));
    } else if (message.kind === "browser.operation") {
      operations.push(message);
      extension.send(
        JSON.stringify({
          kind: "browser.operation.result",
          requestId: message.requestId,
          operationId: message.operationId,
          ok: true,
          result: {
            kind: "semantic",
            source: "website",
            trust: "untrusted",
            target: tabTarget,
            documentEpoch: 4,
            snapshotId: "44444444-4444-4444-8444-444444444444",
            url: "https://example.test/page",
            nodes: [],
            truncated: false,
          },
        }),
      );
    }
  });
  return { service, extension, browserSocket, server, cdpCommands, operations };
}

test("end to end over the browser socket: cast, input, pause, hand-back, resume", async () => {
  const harness = await createHarness();
  const { service, extension, cdpCommands, operations } = harness;
  const tabTarget = target(19);
  const hub = service.tabHandoffs();
  try {
    const handle = await hub.start({ tabId: 19 });
    assert.ok(cdpCommands.length === 0, "no cast starts before the viewer arrives");
    // The agent's next step on this tab is held while the hand-off is open.
    const step = service.execute("55555555-5555-4555-8555-555555555555", "tool-e2e", {
      steps: [{ op: "observe", target: tabTarget, kind: "semantic" }],
    });
    await wait(150);
    assert.equal(operations.length, 0, "dispatch is paused on the handed-off tab");

    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    assert.ok(
      cdpCommands.some((m) => m.method === "Page.startScreencast" && m.params.format === "jpeg"),
      "the cast starts on the real browser channel",
    );
    extension.send(
      JSON.stringify({
        kind: "cdp.event",
        tabId: 19,
        method: "Page.screencastFrame",
        params: {
          data: "QUJD",
          sessionId: 5,
          metadata: { timestamp: 1, deviceWidth: 1000, deviceHeight: 500 },
        },
      }),
    );
    const frame = await nextMessage(messages, "frame");
    assert.equal(frame.data, "QUJD");
    await wait(50);
    assert.ok(
      cdpCommands.some((m) => m.method === "Page.screencastFrameAck" && m.params.sessionId === 5),
      "the relay acks the frame back to the browser",
    );
    socket.send(JSON.stringify({ type: "mouse", action: "down", fx: 0.5, fy: 0.5 }));
    await wait(80);
    const input = cdpCommands.find((m) => m.method === "Input.dispatchMouseEvent");
    assert.deepEqual(input.params, {
      type: "mousePressed",
      x: 500,
      y: 250,
      button: "left",
      clickCount: 1,
      buttons: 1,
    });

    socket.send(JSON.stringify({ type: "handback" }));
    const outcome = JSON.parse(await step);
    assert.equal(outcome.steps[0].disposition, "completed", "the held step runs after hand-back");
    assert.equal(operations.length, 1);
    await assert.rejects(
      viewerSocket(handle.url.replace("http://", "ws://")),
      /401|410/,
      "the spent link cannot upgrade again",
    );
  } finally {
    await hub.closeAll();
    extension.close();
    harness.browserSocket.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});

test("reconnect grace keeps a held step paused across a viewer socket blip", async () => {
  const harness = await createHarness();
  const { service, extension, operations } = harness;
  const tabTarget = target(19);
  const hub = service.tabHandoffs();
  try {
    const handle = await hub.start({ tabId: 19, reconnectGraceSeconds: 60 });
    const page = await fetch(handle.url);
    const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(cookie, /^graft_handoff_viewer=/);
    const step = service.execute("55555555-5555-4555-8555-555555555555", "tool-reconnect", {
      steps: [{ op: "observe", target: tabTarget, kind: "semantic" }],
    });
    const wsUrl = handle.url.replace("http://", "ws://");
    const first = await viewerSocket(wsUrl, { headers: { cookie } });
    await nextMessage(first.messages, "state");
    first.socket.close();
    await wait(80);
    assert.equal(operations.length, 0, "the held agent step stays paused in the grace window");
    const second = await viewerSocket(wsUrl, { headers: { cookie } });
    await nextMessage(second.messages, "state");
    second.socket.send(JSON.stringify({ type: "handback" }));
    const outcome = JSON.parse(await step);
    assert.equal(outcome.steps[0].disposition, "completed", "hand-back after reconnect resumes");
    assert.equal(operations.length, 1);
  } finally {
    await hub.closeAll();
    extension.close();
    harness.browserSocket.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});

test("human path: a link on another origin navigates to the viewer and goes live", async () => {
  const harness = await createHarness();
  const { service, extension, cdpCommands } = harness;
  const hub = service.tabHandoffs();
  let linkerHandle = "";
  const linker = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<a href="${linkerHandle}">Open the shared tab</a>`);
  });
  try {
    const handle = await hub.start({ tabId: 19 });
    linkerHandle = handle.url;
    await new Promise((resolve) => linker.listen(0, "127.0.0.1", resolve));
    const linkPage = await (await fetch(`http://127.0.0.1:${linker.address().port}/`)).text();
    const href = /href="([^"]+)"/.exec(linkPage)?.[1];
    assert.equal(href, handle.url, "the other origin links straight to the viewer");
    // Following that link is a cross-site top-level navigation; a real browser sends
    // exactly this Fetch Metadata, and the relay must serve the page for the click. A
    // raw request carries the headers verbatim (fetch() would rewrite the mode).
    const navigation = await new Promise((resolve, reject) => {
      const req = httpRequest(
        href,
        {
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(navigation.status, 200, "the clicked-through navigation loads the viewer");
    assert.match(navigation.body, /Hand Back/);
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    assert.ok(
      cdpCommands.some((m) => m.method === "Page.startScreencast"),
      "the cast starts once the clicked-through viewer connects",
    );
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await new Promise((resolve) => linker.close(resolve));
    await hub.closeAll();
    extension.close();
    harness.browserSocket.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});

/**
 * The real executor socket path (`attachNativeExecutor`), not the result-only harness above:
 * a frame the daemon cannot route closes this socket with 1008, exactly as in production.
 * The fake browser answers every DevTools command like the extension does, including the
 * fire-and-forget input and frame-ack commands whose replies carry no waiter of their own.
 */
async function createNativeHarness() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  const grants = new GrantAuthority("chrome-extension://test-extension");
  const executor = {
    role: "extension-executor",
    origin: "chrome-extension://test-extension",
    clientInstanceId: CLIENT,
    browserRunId: RUN,
  };
  server.on("connection", (socket) =>
    attachNativeExecutor(socket, executor, "ws://127.0.0.1/graft/v1", grants, inventory, service),
  );
  const extension = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await once(extension, "open");
  extension.on("error", () => undefined);
  const closed = { code: undefined, reason: undefined };
  extension.on("close", (code, reason) => {
    closed.code = code;
    closed.reason = String(reason);
  });
  const cdpCommands = [];
  extension.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.kind !== "cdp.command") return;
    cdpCommands.push(message);
    extension.send(JSON.stringify({ kind: "cdp.result", id: message.id, result: {} }));
  });
  extension.send(
    JSON.stringify(
      BrowserInventoryFullSchema.parse({
        kind: "browser.inventory.full",
        clientInstanceId: CLIENT,
        browserRunId: RUN,
        generation: 1,
        windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
        tabs: [
          {
            target: target(19),
            windowId: 4,
            index: 0,
            url: "https://example.test/page",
            title: "Page",
            status: "complete",
            active: true,
            pinned: false,
            groupId: -1,
            documentEpoch: 4,
          },
        ],
      }),
    ),
  );
  const started = Date.now();
  while (!service.executorSocket(CLIENT) && Date.now() - started < 3000) await wait(10);
  assert.ok(service.executorSocket(CLIENT), "the fake browser connected as an executor");
  return { service, extension, server, cdpCommands, closed };
}

const screencastFrame = (sessionId) => ({
  kind: "cdp.event",
  tabId: 19,
  method: "Page.screencastFrame",
  params: {
    data: "QUJD",
    sessionId,
    metadata: { timestamp: sessionId, deviceWidth: 1000, deviceHeight: 500 },
  },
});

async function frameWithSession(messages, sessionId) {
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const found = messages.find((m) => m.type === "frame" && m.sessionId === sessionId);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received frame session ${sessionId}`);
}

test("hand-off first, no CDP endpoint ever started: cast frames and input keep the socket open", async () => {
  const harness = await createNativeHarness();
  const { service, extension, cdpCommands, closed } = harness;
  const hub = service.tabHandoffs();
  try {
    assert.deepEqual(await service.cdpStatus(), { running: false }, "no endpoint started");
    const handle = await hub.start({ tabId: 19 });
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    assert.ok(
      cdpCommands.some((m) => m.method === "Page.startScreencast"),
      "the cast starts with no pre-existing CDP consumer",
    );
    extension.send(JSON.stringify(screencastFrame(5)));
    assert.equal((await frameWithSession(messages, 5)).data, "QUJD");
    await wait(80);
    assert.equal(closed.code, undefined, "a cast frame must not close the executor socket");
    assert.equal(extension.readyState, WebSocket.OPEN, "the executor socket stays open");

    socket.send(JSON.stringify({ type: "mouse", action: "down", fx: 0.5, fy: 0.5 }));
    socket.send(JSON.stringify({ type: "key", action: "down", key: "a", code: "KeyA", text: "a" }));
    await wait(120);
    assert.ok(
      cdpCommands.some((m) => m.method === "Input.dispatchMouseEvent"),
      "viewer mouse input reaches the browser without an endpoint",
    );
    assert.ok(
      cdpCommands.some((m) => m.method === "Input.dispatchKeyEvent"),
      "viewer key input reaches the browser without an endpoint",
    );
    assert.ok(
      cdpCommands.some((m) => m.method === "Page.screencastFrameAck" && m.params.sessionId === 5),
      "the relay acks the frame back to the browser",
    );
    assert.equal(closed.code, undefined, "input replies must not close the executor socket");
    assert.equal(extension.readyState, WebSocket.OPEN, "the executor socket stays open");

    extension.send(JSON.stringify(screencastFrame(6)));
    assert.equal((await frameWithSession(messages, 6)).data, "QUJD", "the cast survives input");
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(100);
    assert.equal(closed.code, undefined, "hand-back replies must not close the socket");
  } finally {
    await hub.closeAll();
    extension.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});

test("a legacy core.* message gets reload:true and the socket stays open", async () => {
  const harness = await createNativeHarness();
  const { extension, closed } = harness;
  try {
    const ackSeen = once(extension, "message");
    extension.send(JSON.stringify({ kind: "core.attention.watch" }));
    const [raw] = await ackSeen;
    const ack = JSON.parse(raw.toString());
    assert.equal(ack.kind, "browser.executor.heartbeat.ack");
    assert.equal(ack.reload, true);
    assert.equal(ack.clientInstanceId, CLIENT);
    assert.equal(ack.browserRunId, RUN);
    await wait(150);
    assert.equal(closed.code, undefined, "no 1008 close for a legacy core.* message");
    assert.equal(extension.readyState, WebSocket.OPEN, "the executor socket stays open");
    // The normal handshake is unaffected: a heartbeat still gets its ack.
    const beatSeen = once(extension, "message");
    extension.send(
      JSON.stringify({
        kind: "browser.executor.heartbeat",
        clientInstanceId: CLIENT,
        browserRunId: RUN,
      }),
    );
    const [beatRaw] = await beatSeen;
    const beat = JSON.parse(beatRaw.toString());
    assert.equal(beat.kind, "browser.executor.heartbeat.ack");
    assert.equal(extension.readyState, WebSocket.OPEN);
  } finally {
    extension.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});

test("an unknown executor kind still closes the socket with 1008", async () => {
  const harness = await createNativeHarness();
  const { extension, closed } = harness;
  try {
    const closeSeen = once(extension, "close");
    extension.send(JSON.stringify({ kind: "definitely.unknown-kind", hello: "world" }));
    const [code, reason] = await closeSeen;
    assert.equal(code, 1008);
    assert.equal(String(reason), "Unsupported executor message");
    assert.equal(closed.code, 1008);
  } finally {
    extension.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
});
