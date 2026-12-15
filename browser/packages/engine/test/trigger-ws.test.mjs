// The ws trigger tap: while active it starts the streams recorder on web tabs and hands
// received WebSocket frames to the extension forwarder; while inactive it costs nothing and
// delivers nothing. Fake chrome, fake CDP: no browser is launched.
import assert from "node:assert/strict";
import test from "node:test";

const sent = [];
const tabUpdated = [];
const tabCreated = [];
globalThis.chrome = {
  debugger: {
    sendCommand: async (target, method) => {
      sent.push({ tabId: target.tabId, method });
      return {};
    },
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
    attach: async () => undefined,
    detach: async () => undefined,
  },
  tabs: {
    onUpdated: { addListener: (listener) => tabUpdated.push(listener) },
    onCreated: { addListener: (listener) => tabCreated.push(listener) },
    onRemoved: { addListener() {} },
    query: async () => [],
  },
  runtime: { onInstalled: { addListener() {} } },
  storage: {},
  action: { setBadgeText: async () => {} },
};
const streams = await import("../dist/native-browser-streams.js");
const tap = await import("../dist/native-browser-trigger-ws.js");
const { recordFrame, streamsActive, streamsTabForTest } = streams;
const { installEngineListeners } = await import("../dist/native-engine-install.js");
try {
  installEngineListeners();
} catch {
  // Unrelated modules need chrome APIs this fake leaves out; ours install first-come.
}

const frameOf = (kind, direction) => ({
  kind,
  direction,
  stream: "w1",
  url: "wss://s.test/live",
  data: '{"price":42}',
});

test("inactive tap delivers nothing and starts nothing", async () => {
  streamsTabForTest(7);
  const seen = [];
  const off = tap.onTriggerWsFrame((tabId, frame) => seen.push({ tabId, frame }));
  recordFrame(7, frameOf("ws", "received"));
  assert.deepEqual(seen, []);
  assert.equal(tabUpdated.length >= 1, true);
  off();
});

test("active tap hands received ws frames to the forwarder, sent and sse excluded", async () => {
  const seen = [];
  const off = tap.onTriggerWsFrame((tabId, frame) => seen.push({ tabId, kind: frame.kind }));
  tap.setWsTriggerActive(true);
  assert.equal(tap.wsTriggerActive(), true);
  recordFrame(7, frameOf("ws", "received"));
  recordFrame(7, frameOf("ws", "sent"));
  recordFrame(7, frameOf("sse", "received"));
  assert.deepEqual(seen, [{ tabId: 7, kind: "ws" }]);
  tap.setWsTriggerActive(false);
  recordFrame(7, frameOf("ws", "received"));
  assert.equal(seen.length, 1);
  off();
});

test("a completed web tab starts streaming while the tap is active", async () => {
  tap.setWsTriggerActive(true);
  for (const listener of tabUpdated)
    listener(9, { status: "complete" }, { url: "https://s.test/page" });
  for (let i = 0; i < 50 && !streamsActive(9); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(streamsActive(9), true);
  assert.equal(
    sent.some((call) => call.tabId === 9 && call.method === "Network.enable"),
    true,
  );
  tap.setWsTriggerActive(false);
});
