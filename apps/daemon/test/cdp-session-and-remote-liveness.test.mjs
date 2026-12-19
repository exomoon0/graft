import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { BrowserCdpLink } from "../dist/browser-cdp-link.js";

function fakeSocket(sent) {
  return {
    readyState: WebSocket.OPEN,
    send(payload) {
      sent.push(JSON.parse(String(payload)));
    },
  };
}

test("cdpSession registers its bound tab so incoming cdp.event and post-release cdp.detached frames are consumed", () => {
  const sent = [];
  const socket = fakeSocket(sent);
  const link = new BrowserCdpLink({
    socketFor: (id) => (id === "client-1" ? socket : undefined),
    sockets: () => [socket],
    clientIdOf: (s) => (s === socket ? "client-1" : undefined),
    ownerChatId: () => "chat-1",
    inventories: () => undefined,
    clientIds: () => ["client-1"],
  });

  const received = [];
  const session = link.cdpSession({ clientInstanceId: "client-1", tabId: 42 });
  const off = session.onEvent((clientId, tabId, method) =>
    received.push({ clientId, tabId, method }),
  );

  const consumedWhileOpen = link.handleCdpFrame(
    { kind: "cdp.event", tabId: 42, method: "Network.responseReceived", params: {} },
    socket,
  );
  assert.equal(consumedWhileOpen, true);
  assert.deepEqual(received, [
    { clientId: "client-1", tabId: 42, method: "Network.responseReceived" },
  ]);

  // An unbound tab's event is still not claimed by the handoff/session tap.
  const unboundConsumed = link.handleCdpFrame(
    { kind: "cdp.event", tabId: 99, method: "Network.responseReceived", params: {} },
    socket,
  );
  assert.equal(unboundConsumed, false);

  off();
  session.close();

  // A trailing cdp.detached arriving right after cdp.release is still consumed within the grace window.
  const trailingDetached = link.handleCdpFrame({ kind: "cdp.detached", tabId: 42 }, socket);
  assert.equal(trailingDetached, true);
});

test("browserDisconnected clears active cdpSession tab registrations", () => {
  const sent = [];
  const socket = fakeSocket(sent);
  const link = new BrowserCdpLink({
    socketFor: (id) => (id === "client-1" ? socket : undefined),
    sockets: () => [socket],
    clientIdOf: (s) => (s === socket ? "client-1" : undefined),
    ownerChatId: () => "chat-1",
    inventories: () => undefined,
    clientIds: () => ["client-1"],
  });

  link.cdpSession({ clientInstanceId: "client-1", tabId: 7 });
  link.browserDisconnected("client-1");

  const afterDisconnect = link.handleCdpFrame(
    { kind: "cdp.event", tabId: 7, method: "Page.loadEventFired", params: {} },
    socket,
  );
  assert.equal(afterDisconnect, false);
});

test("cdpSession binds once on first owner and releases once only after the final owner closes", () => {
  const sent = [];
  const socket = fakeSocket(sent);
  const link = new BrowserCdpLink({
    socketFor: (id) => (id === "client-1" ? socket : undefined),
    sockets: () => [socket],
    clientIdOf: (s) => (s === socket ? "client-1" : undefined),
    ownerChatId: () => "chat-1",
    inventories: () => undefined,
    clientIds: () => ["client-1"],
  });

  const a = link.cdpSession({ clientInstanceId: "client-1", tabId: 55 });
  const b = link.cdpSession({ clientInstanceId: "client-1", tabId: 55 });
  assert.deepEqual(
    sent.map((frame) => frame.kind),
    ["cdp.bind"],
  );

  // Closing A twice must not release the shared extension binding while B is open.
  a.close();
  a.close();
  assert.deepEqual(
    sent.map((frame) => frame.kind),
    ["cdp.bind"],
  );

  const received = [];
  const off = b.onEvent((_c, tabId, method) => received.push({ tabId, method }));
  assert.equal(
    link.handleCdpFrame(
      { kind: "cdp.event", tabId: 55, method: "Page.loadEventFired", params: {} },
      socket,
    ),
    true,
  );
  assert.deepEqual(received, [{ tabId: 55, method: "Page.loadEventFired" }]);
  off();

  // Final close emits a single cdp.release and opens the post-release grace window.
  b.close();
  b.close();
  assert.deepEqual(
    sent.map((frame) => frame.kind),
    ["cdp.bind", "cdp.release"],
  );
  assert.equal(link.handleCdpFrame({ kind: "cdp.detached", tabId: 55 }, socket), true);
});
