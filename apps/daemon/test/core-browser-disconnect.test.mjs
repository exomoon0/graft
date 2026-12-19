// A `graft repl` cell runs only while its client is connected: when the CLI is cancelled and its
// socket closes mid-cell, the cell is aborted and the session is released with its tabs tidied.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { handleBrowserRun } from "../dist/core-browser.js";

function socket() {
  const ws = new EventEmitter();
  ws.sent = [];
  ws.readyState = WebSocket.OPEN;
  ws.send = (text) => ws.sent.push(JSON.parse(text));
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

test("closing the client mid-cell aborts the cell and tidies the session's tabs", async () => {
  const ws = socket();
  const browser = fakeBrowser();
  assert.equal(handleBrowserRun(ws, run(), browser, "/tmp"), true);
  await new Promise((done) => setTimeout(done, 0));
  const cell = browser.calls[0];
  assert.equal(cell.signal.aborted, false);
  ws.readyState = WebSocket.CLOSED;
  ws.emit("close");
  assert.equal(cell.signal.aborted, true, "the in-flight cell is aborted at once");
  // The in-flight abandon keeps its reset release (its realm goes with the dead cell); the
  // last-client release that fires with it carries no reset.
  const release = browser.calls.find((call) => call.raw.release && call.raw.reset === true);
  assert.deepEqual(release.raw, { release: true, reset: true, tidy: true });
  assert.equal(release.chatId, cell.chatId);
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(ws.sent.length, 0, "nothing is sent to a closed socket");
});

test("a finished cell's session still releases when its last client later closes", async () => {
  // The claims outlive the cell: a worker stopped between calls has nothing in flight to
  // abandon, so the socket close is the only release signal. Leaving it undone strands the
  // session's tabs locked for every later session.
  const ws = socket();
  const browser = fakeBrowser();
  browser.execute = (chatId, id, raw, signal) => {
    browser.calls.push({ chatId, raw, signal });
    return Promise.resolve(JSON.stringify({ value: 2 }));
  };
  handleBrowserRun(ws, { ...run(), session: "site-to-api" }, browser, "/tmp");
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(ws.sent[0].value, 2);
  ws.emit("close");
  const releases = browser.calls.filter((call) => call.raw.release);
  assert.equal(releases.length, 1);
  // No reset: a later client rebinds this session with its realm intact.
  assert.deepEqual(releases[0].raw, { release: true, tidy: true });
});

test("one-shot REPL closes only when the last REPL client for its scoped session exits", async () => {
  const browser = fakeBrowser();
  browser.execute = (chatId, id, raw, signal) => {
    browser.calls.push({ chatId, raw, signal });
    return Promise.resolve(JSON.stringify({ value: 2 }));
  };
  const first = socket();
  const second = socket();
  const sdk = socket();
  for (const ws of [first, second])
    handleBrowserRun(ws, { ...run(), session: "cli", tidyOnExit: true }, browser, "/tmp");
  handleBrowserRun(sdk, { ...run(), session: "sdk" }, browser, "/tmp");
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(first.sent[0].value, 2);
  first.emit("close");
  sdk.emit("close");
  assert.equal(browser.calls.filter((call) => call.raw.release).length, 0);
  second.emit("close");
  const releases = browser.calls.filter((call) => call.raw.release);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].chatId, browser.calls[0].chatId);
  assert.deepEqual(releases[0].raw, { release: true, tidy: true });
});
