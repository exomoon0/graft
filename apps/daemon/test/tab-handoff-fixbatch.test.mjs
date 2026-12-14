// Hand-off fix batch: quick-tunnel banner parsing, relay lazy rebind at zero sessions, and
// drag/double-click/right/wheel/touch/DPR mapping. No real browser here: the DevTools
// channel and the viewer socket are faked, exactly as in tab-handoff.test.mjs.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { mapViewerInput } from "../dist/tab-handoff-input.js";
import { tabHandoffHtml } from "../dist/tab-handoff-html.js";
import { extractTunnelUrl, spawnEphemeralTunnel } from "../dist/tab-handoff-tunnel.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function fakeChannel() {
  const listeners = new Set();
  const commands = [];
  const sent = [];
  return {
    commands,
    sent,
    bind: (t) => sent.push(["bind", t.tabId]),
    release: (t) => sent.push(["release", t.tabId]),
    command: async (t, method, params) => (commands.push([method, params]), {}),
    fire: (t, method, params) => commands.push([method, params]),
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
    emit: (clientId, tabId, method, params, sessionId) => {
      for (const handler of listeners) handler(clientId, tabId, method, params, sessionId);
    },
  };
}

const resolver = async (tabId) => ({
  target: target(tabId),
  chatId: "chat-1",
  title: "Example <Tab>",
});

function viewerSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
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

test("spawnEphemeralTunnel picks the trycloudflare host, not the terms URL printed first", async () => {
  // A realistic quick-tunnel banner: the terms URL lands before the tunnel host, the host
  // line itself is split across stderr chunks, and the suffix is trailing banner text.
  const chunks = [
    "2026-12-15T00:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment.\n" +
      "2026-12-15T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...\n" +
      "2026-12-15T00:00:00Z INF |  https://www.cloudflare.com/website-terms/  |\n",
    "2026-12-15T00:00:01Z INF |  https://lonely-",
    "river-42.trycloudflare.com  |\n",
  ];
  assert.equal(extractTunnelUrl(chunks.join("")), "https://lonely-river-42.trycloudflare.com");
  assert.equal(extractTunnelUrl(chunks[0]), undefined, "the terms URL alone is not a tunnel");
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => undefined;
    void Promise.resolve().then(async () => {
      for (const chunk of chunks) {
        child.stderr.emit("data", Buffer.from(chunk));
        await wait(40);
      }
    });
    return child;
  };
  let settled = false;
  const tunnelPromise = spawnEphemeralTunnel(
    "http://127.0.0.1:9999/handoff/t",
    "cloudflared",
    fakeSpawn,
  );
  void tunnelPromise.then(() => {
    settled = true;
  });
  // Terms + partial host have arrived by now (~50ms); the host completes at ~80ms.
  await wait(55);
  assert.equal(settled, false, "the terms URL chunk must not resolve the tunnel early");
  const tunnel = await tunnelPromise;
  assert.equal(tunnel.publicUrl, "https://lonely-river-42.trycloudflare.com");
  assert.doesNotMatch(tunnel.publicUrl, /cloudflare\.com\/website-terms/);
  tunnel.stop();
});

test("the relay stays bound at zero sessions (spent links answer cleanly) and lazily rebinds on a new address", async () => {
  const spawned = [];
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    spawnTunnel: async (url) => (
      spawned.push(url),
      {
        publicUrl: "https://lonely-river-42.trycloudflare.com",
        stop: () => spawned.push("stopped"),
      }
    ),
  });
  try {
    const first = await hub.start({ tabId: 31 });
    assert.equal((await fetch(first.url)).status, 200);
    assert.equal(hub.stop(first.id), true);
    await wait(100);
    // Zero sessions: the relay stays bound, so the spent link answers 410 on the page
    // (and 401 on a socket upgrade, see tab-handoff-e2e) instead of ECONNREFUSED.
    assert.equal(
      (await fetch(first.url)).status,
      410,
      "the bound relay answers the spent link cleanly at zero sessions",
    );
    await assert.rejects(
      viewerSocket(first.url.replace("http://", "ws://")),
      /401|410/,
      "the spent link cannot upgrade again at zero sessions",
    );
    // A different bind plus a tunnel: lazily closes the idle relay and rebinds, instead
    // of throwing HANDOFF_BIND_IN_USE.
    const second = await hub.start({ tabId: 32, bind: "::1", tunnel: true });
    await assert.rejects(fetch(first.url), "the lazy rebind closed the old listener");
    assert.equal(second.bind, "::1");
    assert.equal(second.tunnel, "https://lonely-river-42.trycloudflare.com");
    assert.match(second.url, /^https:\/\/lonely-river-42\.trycloudflare\.com\/handoff\//);
    assert.match(spawned[0], /^http:\/\/\[::1\]:\d+\/handoff\//, "tunnel wraps the new bind");
    assert.equal(hub.stop(second.id), true);
    await wait(100);
    // And the plain loopback bind works again after that, no daemon restart anywhere.
    const third = await hub.start({ tabId: 33 });
    assert.equal((await fetch(third.url)).status, 200);
    hub.stop(third.id);
  } finally {
    await hub.closeAll();
  }
});

test("drag, double-click, right/middle, wheel, touch and DPR map to DevTools shapes", () => {
  const viewport = { width: 1000, height: 500 };
  // A press-hold-drag-release keeps buttons:1 on the moves, so the slider engages.
  const drag = [
    { type: "mouse", action: "down", fx: 0.1, fy: 0.5, button: "left" },
    { type: "mouse", action: "move", fx: 0.3, fy: 0.5, buttons: 1 },
    { type: "mouse", action: "move", fx: 0.6, fy: 0.5, buttons: 1 },
    { type: "mouse", action: "up", fx: 0.6, fy: 0.5, button: "left" },
  ].flatMap((m) => mapViewerInput(m, viewport));
  assert.deepEqual(
    drag.map((c) => [c.params.type, c.params.x, c.params.buttons]),
    [
      ["mousePressed", 100, 1],
      ["mouseMoved", 300, 1],
      ["mouseMoved", 600, 1],
      ["mouseReleased", 600, 0],
    ],
  );
  // Double-click carries clickCount 2 on both edges; right and middle keep their button.
  for (const [button, count] of [
    ["right", 2],
    ["middle", 1],
  ]) {
    const [down] = mapViewerInput(
      { type: "mouse", action: "down", fx: 0.5, fy: 0.5, button, clickCount: count },
      viewport,
    );
    assert.equal(down.params.button, button);
    assert.equal(down.params.clickCount, count);
    assert.equal(down.params.buttons, 1);
  }
  // Hover is a plain mouseMoved (buttons 0 when the viewer reports none held).
  assert.deepEqual(
    mapViewerInput({ type: "mouse", action: "move", fx: 0.2, fy: 0.2, buttons: 0 }, viewport)[0]
      .params,
    { type: "mouseMoved", x: 200, y: 100, buttons: 0 },
  );
  // Wheel and a touch drag (start/move/end) keep their shapes.
  assert.deepEqual(
    mapViewerInput(
      { type: "mouse", action: "wheel", fx: 0.5, fy: 0.5, deltaX: 4, deltaY: -120 },
      viewport,
    )[0].params,
    { type: "mouseWheel", x: 500, y: 250, deltaX: 4, deltaY: -120 },
  );
  for (const [action, type] of [
    ["start", "touchStart"],
    ["move", "touchMove"],
    ["end", "touchEnd"],
  ]) {
    const [touch] = mapViewerInput(
      { type: "touch", action, points: [{ fx: 0.25, fy: 0.75, id: 3 }] },
      viewport,
    );
    assert.equal(touch.params.type, type);
    assert.deepEqual(touch.params.touchPoints, [{ x: 250, y: 375, id: 3 }]);
  }
  // Retina: reported frame pixels are divided by the device scale factor (CSS pixels).
  const retina = { width: 2000, height: 1000, deviceScaleFactor: 2 };
  assert.deepEqual(
    mapViewerInput({ type: "mouse", action: "down", fx: 0.5, fy: 0.5 }, retina)[0].params,
    { type: "mousePressed", x: 500, y: 250, button: "left", clickCount: 1, buttons: 1 },
  );
});

test("a drag burst over the relay socket stays live and maps to DevTools", async () => {
  // The same gestures over a real relay socket: order preserved, socket never drops, and a
  // burst of drag moves neither errors nor flips the viewer to a disconnect state.
  const channel = fakeChannel();
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 35 });
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    channel.emit(CLIENT, 35, "Page.screencastFrame", {
      data: "QUJD",
      sessionId: 1,
      metadata: { timestamp: 1, deviceWidth: 1000, deviceHeight: 500 },
    });
    await nextMessage(messages, "frame");
    for (let i = 0; i < 120; i++)
      socket.send(
        JSON.stringify({ type: "mouse", action: "move", fx: i / 120, fy: 0.5, buttons: 1 }),
      );
    socket.send(JSON.stringify({ type: "mouse", action: "down", fx: 0, fy: 0.5, clickCount: 2 }));
    socket.send(JSON.stringify({ type: "mouse", action: "up", fx: 0, fy: 0.5, clickCount: 2 }));
    socket.send(
      JSON.stringify({ type: "mouse", action: "down", fx: 0.5, fy: 0.5, button: "right" }),
    );
    socket.send(JSON.stringify({ type: "touch", action: "move", points: [{ fx: 0.4, fy: 0.4 }] }));
    await wait(150);
    assert.equal(socket.readyState, WebSocket.OPEN, "the drag burst never drops the socket");
    assert.equal(
      messages.filter((m) => m.type === "error" || m.state === "browser-disconnected").length,
      0,
      "no refused input and no reconnect state from the drag",
    );
    const pressed = channel.commands.filter(
      ([m, p]) => m === "Input.dispatchMouseEvent" && p.type === "mousePressed",
    );
    assert.deepEqual(pressed[0][1], {
      type: "mousePressed",
      x: 0,
      y: 250,
      button: "left",
      clickCount: 2,
      buttons: 1,
    });
    assert.equal(pressed[1][1].button, "right");
    assert.ok(
      channel.commands.some(([m, p]) => m === "Input.dispatchTouchEvent" && p.type === "touchMove"),
    );
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(80);
  } finally {
    await hub.closeAll();
  }
});

test("the viewer page blocks the native image drag and coalesces pointermove to ~30Hz", () => {
  const html = tabHandoffHtml("Tab");
  assert.match(html, /<img[^>]*draggable="false"/, "the cast image itself is not draggable");
  assert.match(html, /touch-action:none/, "touch drags go to the page, not the browser");
  assert.match(html, /user-select:none/, "no text selection while dragging");
  assert.match(html, /addEventListener\("dragstart", \(e\) => e\.preventDefault\(\)\)/);
  assert.match(html, /setPointerCapture\(e\.pointerId\)/, "press captures the pointer");
  assert.match(html, /releasePointerCapture\(e\.pointerId\)/, "release frees the capture");
  assert.match(html, /"pointercancel"/, "a cancelled drag still sends the release");
  assert.match(html, /setTimeout\(flushMove, 33\)/, "pointermove coalesces to ~30Hz");
  assert.match(html, /clickCount: e\.detail === 2 \? 2 : 1/, "double-click carries clickCount 2");
  assert.match(html, /buttons: e\.buttons \|\| 0/, "drag moves carry the held-button bitmask");
});
