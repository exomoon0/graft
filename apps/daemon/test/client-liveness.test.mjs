// A dead CLI process, not only a closed socket, cancels what it left running: the daemon watches
// the pid the client sent in its hello, so a SIGKILLed or crashed caller cannot keep a cell (or a
// hand-off waiting on the user) driving Chrome.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { handleBrowserRun } from "../dist/core-browser.js";
import { processAlive, watchClientPid, watchClientSocket } from "../dist/client-liveness.js";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function socket() {
  const ws = new EventEmitter();
  ws.sent = [];
  ws.readyState = WebSocket.OPEN;
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  ws.terminate = () => {
    ws.readyState = WebSocket.CLOSED;
    ws.emit("close");
  };
  return ws;
}

function fakeBrowser() {
  const calls = [];
  return {
    calls,
    execute(chatId, id, raw, signal) {
      calls.push({ chatId, raw, signal });
      if (!raw.codeCell) return Promise.resolve("{}");
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(JSON.stringify({ error: "CANCELLED" }))),
      );
    },
  };
}

const run = () => ({
  kind: "core.browser.run",
  requestId: randomUUID(),
  session: "s",
  code: "await new Promise(() => {})",
});

test("a dead client pid aborts its in-flight cell and tidies its tab", async () => {
  const ws = socket();
  const browser = fakeBrowser();
  assert.equal(handleBrowserRun(ws, run(), browser, "/tmp"), true);
  await sleep(0);
  const cell = browser.calls[0];
  assert.equal(cell.signal.aborted, false, "the cell runs while its caller is alive");
  watchClientSocket(ws, 4242, { alive: () => false, intervalMs: 5 });
  await sleep(30);
  assert.equal(ws.readyState, WebSocket.CLOSED, "the dead caller's socket is dropped");
  assert.equal(cell.signal.aborted, true, "the in-flight cell is aborted at once");
  // The in-flight abandon keeps its reset release; the last-client release firing with it
  // carries no reset (a later client of this session keeps its realm).
  const release = browser.calls.find((call) => call.raw.release && call.raw.reset === true);
  assert.deepEqual(release.raw, { release: true, reset: true, tidy: true });
  assert.equal(release.chatId, cell.chatId);
});

test("the watch stops when the client closes its socket first", async () => {
  const ws = socket();
  let gone = 0;
  const stop = watchClientPid(4242, () => (gone += 1), { alive: () => false, intervalMs: 5 });
  stop();
  await sleep(20);
  assert.equal(gone, 0, "a stopped watch never fires");
  const live = watchClientSocket(ws, 4242, { alive: () => false, intervalMs: 5 });
  ws.readyState = WebSocket.CLOSED;
  ws.emit("close");
  await sleep(20);
  assert.equal(gone, 0);
  live();
});

test("a missing, invalid or own pid is never watched", () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(-1), false);
  let gone = 0;
  for (const pid of [undefined, 0, -1, process.pid]) {
    watchClientPid(pid, () => (gone += 1), { alive: () => false, intervalMs: 5 })();
  }
  assert.equal(gone, 0);
});
