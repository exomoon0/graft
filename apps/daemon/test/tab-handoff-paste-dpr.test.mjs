// Hand-off paste and DPR mapping: the viewer's clipboard text reaches the remote tab
// as Input.insertText, Meta/Ctrl+V reaches it as a rawKeyDown carrying its modifier
// bits and the Blink "paste" command, and a cast frame reported in device pixels
// (dsf != 1) maps clicks into CSS pixels. No browser here: the DevTools channel is
// faked and frames/commands are asserted at the relay boundary, exactly as in
// tab-handoff.test.mjs, whose file-size budget this suite sits beside.
import assert from "node:assert/strict";
import test from "node:test";
import WebSocket from "ws";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { mapViewerInput } from "../dist/tab-handoff-input.js";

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

function fakeChannel(commandResult) {
  const listeners = new Set();
  const commands = [];
  const sent = [];
  return {
    commands,
    sent,
    bind: (t) => sent.push(["bind", t.tabId]),
    release: (t) => sent.push(["release", t.tabId]),
    command: async (t, method, params) => (
      commands.push([method, params]),
      commandResult ? commandResult(method, params) : {}
    ),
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

test("paste reaches the tab as Input.insertText, and the paste chord as rawKeyDown with its modifiers", () => {
  // Harmless sentinel only: production code must never log or echo a paste payload,
  // which the malformed-paste assertion below also pins.
  const sentinel = "paste-sentinel-for-test";
  assert.deepEqual(mapViewerInput({ type: "paste", text: sentinel }), [
    { method: "Input.insertText", params: { text: sentinel } },
  ]);
  assert.deepEqual(
    mapViewerInput({ type: "paste", text: "" }),
    [],
    "an empty paste inserts nothing",
  );
  assert.throws(
    () => mapViewerInput({ type: "paste", text: 987654 }),
    (error) => {
      assert.match(error.message, /INVALID_HANDOFF_INPUT/);
      assert.doesNotMatch(error.message, /987654/, "a malformed paste never echoes its payload");
      return true;
    },
  );
  // Meta+V (macOS) and Ctrl+V (other platforms) both map to the paste editing command,
  // with the modifier bit field carried through and no inserted text of their own.
  for (const modifiers of [4, 2]) {
    assert.deepEqual(
      mapViewerInput({ type: "key", action: "down", key: "v", code: "KeyV", modifiers })[0],
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "rawKeyDown",
          key: "v",
          code: "KeyV",
          windowsVirtualKeyCode: 86,
          modifiers,
          commands: ["paste"],
        },
      },
    );
  }
  // Boolean modifier fields build the same bit field when a client sends those instead.
  const boolChord = mapViewerInput({
    type: "key",
    action: "down",
    key: "v",
    code: "KeyV",
    metaKey: true,
  })[0];
  assert.equal(boolChord.params.modifiers, 4);
  assert.deepEqual(boolChord.params.commands, ["paste"]);
  // Other shortcuts keep their key and gain their held modifiers (Ctrl+A select-all).
  assert.deepEqual(
    mapViewerInput({ type: "key", action: "down", key: "a", code: "KeyA", modifiers: 2 })[0].params,
    { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 },
  );
  assert.equal(
    mapViewerInput({ type: "key", action: "up", key: "v", code: "KeyV", modifiers: 4 })[0].params
      .type,
    "keyUp",
    "the chord release is a plain keyUp carrying its modifiers",
  );
});

test("a dsf-aware viewport maps fractions to CSS pixels, not device pixels", () => {
  // Reported frame 1536x864 at dsf 1.2 is a 1280x720 CSS viewport: the centre of the
  // picture is (640, 360) in the CSS coordinates CDP input expects, not (768, 432).
  const viewport = { width: 1536, height: 864, deviceScaleFactor: 1.2 };
  assert.deepEqual(mapViewerInput({ type: "mouse", action: "move", fx: 0.5, fy: 0.5 }, viewport), [
    { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 640, y: 360 } },
  ]);
  assert.deepEqual(
    mapViewerInput(
      { type: "touch", action: "start", points: [{ fx: 0.25, fy: 0.75, id: 3 }] },
      viewport,
    )[0].params.touchPoints,
    [{ x: 320, y: 540, id: 3 }],
  );
  // Without a known factor the reported size is the CSS size, exactly as before.
  assert.equal(
    mapViewerInput(
      { type: "mouse", action: "move", fx: 0.5, fy: 0.5 },
      { width: 1536, height: 864 },
    )[0].params.x,
    768,
  );
  // A nonsensical factor is ignored rather than mis-mapping every click.
  assert.equal(
    mapViewerInput(
      { type: "mouse", action: "move", fx: 0.5, fy: 0.5 },
      { width: 1000, height: 500, deviceScaleFactor: 99 },
    )[0].params.x,
    500,
  );
});

test("viewer paste and Meta+V over the socket reach the fake tab as insertText and a paste chord", async () => {
  const channel = fakeChannel();
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 29 });
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    const sentinel = "paste-sentinel-for-test";
    socket.send(JSON.stringify({ type: "paste", text: sentinel }));
    socket.send(
      JSON.stringify({ type: "key", action: "down", key: "v", code: "KeyV", modifiers: 4 }),
    );
    await wait(80);
    assert.ok(
      channel.commands.some(([m, p]) => m === "Input.insertText" && p.text === sentinel),
      "the paste event path inserts the viewer clipboard text in the remote tab",
    );
    const chord = channel.commands.find(
      ([m, p]) => m === "Input.dispatchKeyEvent" && p.type === "rawKeyDown",
    );
    assert.deepEqual(chord?.[1], {
      type: "rawKeyDown",
      key: "v",
      code: "KeyV",
      windowsVirtualKeyCode: 86,
      modifiers: 4,
      commands: ["paste"],
    });
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await hub.closeAll();
  }
});

test("the cast derives the frame-to-CSS scale from layout metrics and clicks land in CSS pixels", async () => {
  // The fake tab reports a 1536x864 frame for a 1280x720 CSS layout viewport (dsf 1.2),
  // as in the live smoke where uncorrected clicks overshot by that factor.
  const channel = fakeChannel((method) =>
    method === "Page.getLayoutMetrics"
      ? { layoutViewport: { clientWidth: 1280, clientHeight: 720 } }
      : {},
  );
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 31 });
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    assert.ok(
      channel.commands.some(([m]) => m === "Page.getLayoutMetrics"),
      "the cast reads the CSS viewport size once",
    );
    channel.emit(
      CLIENT,
      31,
      "Page.screencastFrame",
      {
        data: "QUJD",
        sessionId: 9,
        metadata: { timestamp: 1, deviceWidth: 1536, deviceHeight: 864 },
      },
      9,
    );
    const frame = await nextMessage(messages, "frame");
    assert.equal(frame.metadata.deviceScaleFactor, 1.2);
    socket.send(JSON.stringify({ type: "mouse", action: "down", fx: 0.5, fy: 0.5 }));
    await wait(80);
    const pressed = channel.commands.find(
      ([m, p]) => m === "Input.dispatchMouseEvent" && p.type === "mousePressed",
    );
    assert.deepEqual(pressed[1], {
      type: "mousePressed",
      x: 640,
      y: 360,
      button: "left",
      clickCount: 1,
      buttons: 1,
    });
    socket.send(JSON.stringify({ type: "handback" }));
    await wait(50);
  } finally {
    await hub.closeAll();
  }
});
