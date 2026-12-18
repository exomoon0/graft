import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { resetBrowserConnections } from "../dist/wake-reset.js";

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  sent = [];
  send(text) {
    this.sent.push(text);
  }
  terminate() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.from(""));
  }
}

test("resetConnections terminates every browser/extension socket so it reconnects fresh", () => {
  const service = new BrowserControlService();
  const first = new FakeSocket();
  const second = new FakeSocket();
  service.connectExecutor("browser-a", first);
  service.connectExecutor("browser-b", second);
  assert.equal(service.connectedBrowsers().length, 2);
  assert.equal(resetBrowserConnections(service), 2);
  assert.equal(first.readyState, WebSocket.CLOSED);
  assert.equal(second.readyState, WebSocket.CLOSED);
  assert.equal(service.connectedBrowsers().length, 0);
  assert.equal(resetBrowserConnections(service), 0);
});
