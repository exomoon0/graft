// The loopback-only raw CDP fallback a Node runtime (the daemon, the bridge) serves for a tab
// whose chrome.debugger.attach another extension's frame blocks. Runs against a local fake
// Chrome DevTools endpoint: /json/list plus a page-target WebSocket, both on 127.0.0.1. Only
// page-level commands are relayed, only loopback sockets are ever dialled, and sockets close on
// release, on idleness, and never keep a caller waiting forever.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const { createLoopbackCdpHandler, loopbackMethodAllowed, loopbackPageWsUrl } =
  await import("../packages/cdp/dist/index.js");

/** A local fake Chrome: /json/list plus one page-target DevTools WebSocket. */
async function fakeChrome() {
  const sockets = new Set();
  const origins = [];
  let port = 0;
  const http = createServer((request, response) => {
    if (request.url === "/json/list") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify([
          {
            id: "TARGET-1",
            type: "page",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/TARGET-1`,
          },
          {
            id: "TARGET-2",
            type: "page",
            webSocketDebuggerUrl: `ws://example.test:1/devtools/page/TARGET-2`,
          },
        ]),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (request, socket, head) => {
    origins.push(request.headers.origin);
    wss.handleUpgrade(request, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (raw) => {
        const message = JSON.parse(String(raw));
        if (message.method === "Page.neverAnswers") return;
        const body =
          message.method === "Page.explodes"
            ? { id: message.id, error: { code: -32000, message: "exploded" } }
            : {
                id: message.id,
                result: { method: message.method, params: message.params ?? null },
              };
        ws.send(JSON.stringify(body));
      });
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  port = http.address().port;
  return {
    port,
    origins,
    sockets,
    close: () => {
      for (const socket of sockets) socket.terminate();
      wss.close();
      http.close();
    },
  };
}

test("only page-level CDP commands are relayed", () => {
  assert.equal(loopbackMethodAllowed("Input.dispatchMouseEvent"), true);
  assert.equal(loopbackMethodAllowed("Runtime.evaluate"), true);
  assert.equal(loopbackMethodAllowed("Page.navigate"), true);
  assert.equal(loopbackMethodAllowed("Browser.getVersion"), false);
  assert.equal(loopbackMethodAllowed("Target.createTarget"), false);
  assert.equal(loopbackMethodAllowed("not a method"), false);
  assert.equal(loopbackMethodAllowed(""), false);
});

test("a page socket is accepted only when it is loopback on the profile's own port", () => {
  const target = { webSocketDebuggerUrl: "ws://127.0.0.1:21001/devtools/page/T1" };
  assert.equal(loopbackPageWsUrl(21001, target), target.webSocketDebuggerUrl);
  assert.equal(
    loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "ws://localhost:21001/x" }),
    "ws://localhost:21001/x",
  );
  assert.equal(
    loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "ws://10.0.0.1:21001/x" }),
    undefined,
  );
  assert.equal(
    loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "ws://127.0.0.1:21002/x" }),
    undefined,
  );
  assert.equal(
    loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "http://127.0.0.1:21001/x" }),
    undefined,
  );
  assert.equal(
    loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "ws://user:pass@127.0.0.1:21001/x" }),
    undefined,
  );
  assert.equal(loopbackPageWsUrl(21001, { webSocketDebuggerUrl: "not a url" }), undefined);
  assert.equal(loopbackPageWsUrl(21001, { webSocketDebuggerUrl: 42 }), undefined);
  assert.equal(loopbackPageWsUrl(0, target), undefined);
});

test("probe, command and release against a real local DevTools endpoint", async () => {
  const chrome = await fakeChrome();
  try {
    const handler = createLoopbackCdpHandler({ resolvePort: () => chrome.port });
    assert.deepEqual(await handler({ action: "probe", targetId: "TARGET-1" }), { available: true });
    // The raw socket carries no Origin header: Chrome's DevTools endpoint rejects one.
    assert.equal(chrome.origins.at(-1), undefined);
    assert.deepEqual(
      await handler({
        action: "command",
        targetId: "TARGET-1",
        method: "Input.dispatchMouseEvent",
        params: { type: "mousePressed", x: 10, y: 20 },
      }),
      {
        result: {
          method: "Input.dispatchMouseEvent",
          params: { type: "mousePressed", x: 10, y: 20 },
        },
      },
    );
    await assert.rejects(
      handler({ action: "command", targetId: "TARGET-1", method: "Browser.getVersion" }),
      /LOOPBACK_CDP_METHOD_DENIED/,
    );
    await assert.rejects(
      handler({ action: "command", targetId: "TARGET-1", method: "Page.explodes" }),
      /LOOPBACK_CDP_ERROR: Page.explodes failed: exploded/,
    );
    assert.deepEqual(await handler({ action: "release", targetId: "TARGET-1" }), {
      released: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(chrome.sockets.size, 0, "release closed the raw socket");
    // A later command reopens the socket on its own.
    assert.deepEqual(
      await handler({ action: "command", targetId: "TARGET-1", method: "Page.enable" }),
      { result: { method: "Page.enable", params: null } },
    );
    handler.close?.();
  } finally {
    chrome.close();
  }
});

test("a missing target or a non-loopback target is unavailable, never dialled", async () => {
  const chrome = await fakeChrome();
  try {
    const handler = createLoopbackCdpHandler({ resolvePort: () => chrome.port });
    assert.deepEqual(await handler({ action: "probe", targetId: "TARGET-404" }), {
      available: false,
    });
    // TARGET-2 lists a remote host: refused before any socket is opened.
    assert.deepEqual(await handler({ action: "probe", targetId: "TARGET-2" }), {
      available: false,
    });
    assert.equal(chrome.sockets.size, 0);
    await assert.rejects(
      handler({ action: "command", targetId: "TARGET-2", method: "Page.enable" }),
      /LOOPBACK_CDP_UNAVAILABLE/,
    );
    await assert.rejects(
      handler({ action: "command", targetId: "TARGET-404", method: "Page.enable" }),
      /LOOPBACK_CDP_UNAVAILABLE/,
    );
  } finally {
    chrome.close();
  }
});

test("a runtime with no port for this browser answers honestly: unavailable", async () => {
  const handler = createLoopbackCdpHandler({ resolvePort: () => undefined });
  assert.deepEqual(await handler({ action: "probe", targetId: "TARGET-1" }), { available: false });
  await assert.rejects(
    handler({ action: "command", targetId: "TARGET-1", method: "Page.enable" }),
    /LOOPBACK_CDP_UNAVAILABLE/,
  );
  const throwing = createLoopbackCdpHandler({
    resolvePort: () => Promise.reject(new Error("gone")),
  });
  assert.deepEqual(await throwing({ action: "probe", targetId: "TARGET-1" }), { available: false });
  assert.deepEqual(await handler({ action: "release", targetId: "TARGET-1" }), { released: false });
  await assert.rejects(
    handler({ action: "bogus", targetId: "TARGET-1" }),
    /LOOPBACK_CDP_UNAVAILABLE: unknown loopback action/,
  );
});

test("an idle socket closes by itself, and close() ends every socket", async () => {
  const chrome = await fakeChrome();
  try {
    const handler = createLoopbackCdpHandler({
      resolvePort: () => chrome.port,
      idleMs: 120,
    });
    await handler({ action: "probe", targetId: "TARGET-1" });
    assert.equal(chrome.sockets.size, 1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(chrome.sockets.size, 0, "the idle socket closed itself");
    const keeper = createLoopbackCdpHandler({ resolvePort: () => chrome.port, idleMs: 60_000 });
    await keeper({ action: "probe", targetId: "TARGET-1" });
    await keeper({ action: "command", targetId: "TARGET-1", method: "Page.enable" });
    assert.equal(chrome.sockets.size, 1);
    keeper.close?.();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(chrome.sockets.size, 0, "close() ended the socket");
  } finally {
    chrome.close();
  }
});
