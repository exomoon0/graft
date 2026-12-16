// SSE and other long-lived streaming responses must not hold UI settle or action-confirm waits.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isStreamingContentType,
  isStreamingRequest,
  isStreamingResponse,
} from "../dist/streaming-response.js";
import {
  QUIET_MS,
  closeWhenQuiet,
  createOpenReceipt,
  noteRequestStart,
  noteRequestStreaming,
  settledRequests,
} from "../dist/evidence/receipt.js";

test("streaming content types, response headers and connection types are recognized", () => {
  assert.equal(isStreamingContentType("text/event-stream"), true);
  assert.equal(isStreamingContentType("text/event-stream; charset=utf-8"), true);
  assert.equal(isStreamingContentType("application/json"), false);
  assert.equal(isStreamingResponse({ mimeType: "text/event-stream" }), true);
  assert.equal(
    isStreamingResponse({
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    true,
  );
  assert.equal(
    isStreamingResponse({
      headers: [{ name: "content-type", value: "multipart/x-mixed-replace; boundary=x" }],
    }),
    true,
  );
  assert.equal(isStreamingResponse({ mimeType: "application/json", headers: {} }), false);
  assert.equal(isStreamingRequest("EventSource"), true);
  assert.equal(isStreamingRequest("WebSocket"), true);
  assert.equal(isStreamingRequest("Fetch"), false);
});

test("a streaming request leaves the confirm receipt and closes quiet at once", async () => {
  let now = 0;
  const receipt = createOpenReceipt("a1", 1, 0);
  noteRequestStart(receipt, {
    id: "sse",
    method: "GET",
    url: "https://shop.test/events",
    at: 0,
  });
  assert.equal(receipt.pending.size, 1);
  noteRequestStreaming(receipt, { id: "sse", at: 10 });
  assert.equal(receipt.pending.size, 0);
  assert.deepEqual(settledRequests(receipt), []);
  now = 10 + QUIET_MS;
  let slept = 0;
  const closed = await closeWhenQuiet(receipt, {
    now: () => now,
    sleep: async () => {
      slept += 1;
    },
  });
  assert.equal(slept, 0);
  assert.equal(closed.open, undefined);
});

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => [...listeners].forEach((fn) => fn(...args)),
  };
}
const onEvent = event();
globalThis.chrome = {
  debugger: { sendCommand: () => new Promise(() => {}), onEvent, onDetach: event() },
  tabs: {
    get: async () => ({ url: "https://stream.test/" }),
    onRemoved: event(),
    onUpdated: event(),
  },
  runtime: { onInstalled: event(), onStartup: event(), id: "x" },
};

const nav = await import("../dist/native-browser-navigation.js");
const { installEngineListeners } = await import("../dist/native-engine-install.js");
try {
  installEngineListeners();
} catch {
  // Listeners for APIs this stub lacks may fail; the navigation ones are installed.
}

const tick = () => new Promise((done) => setImmediate(done));

test("a streaming Fetch response no longer counts as pending for settle", async () => {
  nav.trackBrowserActivity(21);
  onEvent.fire({ tabId: 21 }, "Network.requestWillBeSent", {
    requestId: "a",
    type: "Fetch",
    request: { url: "https://stream.test/events" },
  });
  assert.equal(nav.pendingRequests(21).length, 1);
  onEvent.fire({ tabId: 21 }, "Network.responseReceived", {
    requestId: "a",
    type: "Fetch",
    response: {
      url: "https://stream.test/events",
      status: 200,
      mimeType: "text/event-stream",
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    },
  });
  await tick();
  assert.deepEqual(nav.pendingRequests(21), []);
  // The stream finally closing must not wake the settle clock either.
  onEvent.fire({ tabId: 21 }, "Network.loadingFinished", { requestId: "a" });
  assert.deepEqual(nav.pendingRequests(21), []);
});

test("an EventSource connection is ignored and a normal JSON request is still tracked", async () => {
  nav.trackBrowserActivity(22);
  onEvent.fire({ tabId: 22 }, "Network.requestWillBeSent", {
    requestId: "es",
    type: "EventSource",
    request: { url: "https://stream.test/sse" },
  });
  onEvent.fire({ tabId: 22 }, "Network.requestWillBeSent", {
    requestId: "json",
    type: "Fetch",
    request: { url: "https://stream.test/api" },
  });
  assert.deepEqual(
    nav.pendingRequests(22).map((item) => item.url),
    ["https://stream.test/api"],
  );
  onEvent.fire({ tabId: 22 }, "Network.responseReceived", {
    requestId: "json",
    response: { status: 200, mimeType: "application/json", headers: {} },
  });
  assert.deepEqual(
    nav.pendingRequests(22).map((item) => item.url),
    ["https://stream.test/api"],
  );
  onEvent.fire({ tabId: 22 }, "Network.loadingFinished", { requestId: "json" });
  assert.deepEqual(nav.pendingRequests(22), []);
});
