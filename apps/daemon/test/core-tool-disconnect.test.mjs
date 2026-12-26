// An external tool call (an MCP client, `graft tool`) runs only while its client is connected:
// when the socket closes mid-call the work is aborted, so a gone client cannot leave the daemon
// driving Chrome. A finished call leaves nothing to abort, and an explicit cancel still stops one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { handleToolRequest } from "../dist/core-transport.js";

function socket() {
  const ws = new EventEmitter();
  ws.sent = [];
  ws.readyState = WebSocket.OPEN;
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  return ws;
}

// The slim tool path: browser_code runs a cell through the browser control's execute, with the
// call's signal threaded through. The fake browser records that signal and stays pending (or
// finishes at once) exactly as the test needs.
function deps(t, work) {
  return mkdtemp(join(tmpdir(), "graft-tool-disconnect-")).then((directory) => {
    t.after(() => rm(directory, { recursive: true, force: true }));
    const browser = {
      execute: (_chatId, _id, _input, signal) => work(signal),
    };
    return {
      deps: { browserControl: browser, store: {} },
      directory,
    };
  });
}

const call = (overrides = {}) => ({
  kind: "core.tool.call",
  requestId: randomUUID(),
  tool: "browser_code",
  session: "s",
  arguments: { code: "await new Promise(() => {})" },
  ...overrides,
});

const tick = () => new Promise((done) => setTimeout(done, 0));

async function untilSignal(get) {
  for (let i = 0; i < 200 && !get(); i++) await tick();
}

test("closing the client mid-tool aborts the work and sends nothing", async (t) => {
  const ws = socket();
  let signal;
  const { deps: d, directory } = await deps(
    t,
    (runSignal) =>
      new Promise((resolve) => {
        signal = runSignal;
        runSignal.addEventListener("abort", () => resolve(JSON.stringify({ value: 1 })));
      }),
  );
  assert.equal(
    handleToolRequest(ws, call(), d, directory, async () => {}),
    true,
  );
  await untilSignal(() => signal);
  assert.equal(signal.aborted, false);
  ws.readyState = WebSocket.CLOSED;
  ws.emit("close");
  assert.equal(signal.aborted, true, "the in-flight tool is aborted at once");
  await tick();
  assert.equal(ws.sent.length, 0, "nothing is sent to a closed client");
});

test("a finished tool leaves nothing to abort when the client later closes", async (t) => {
  const ws = socket();
  let signal;
  const { deps: d, directory } = await deps(t, async (runSignal) => {
    signal = runSignal;
    return JSON.stringify({ value: 1 });
  });
  handleToolRequest(ws, call(), d, directory, async () => {});
  await untilSignal(() => ws.sent.length > 0);
  assert.equal(ws.sent[0].kind, "core.tool.result");
  ws.emit("close");
  assert.equal(signal.aborted, false);
});

test("core.tool.cancel still stops a running tool", async (t) => {
  const ws = socket();
  let signal;
  const { deps: d, directory } = await deps(
    t,
    (runSignal) =>
      new Promise((resolve) => {
        signal = runSignal;
        runSignal.addEventListener("abort", () => resolve(JSON.stringify({ value: 1 })));
      }),
  );
  const request = call();
  handleToolRequest(ws, request, d, directory, async () => {});
  await untilSignal(() => signal);
  assert.equal(
    handleToolRequest(
      ws,
      { kind: "core.tool.cancel", requestId: request.requestId },
      d,
      directory,
      async () => {},
    ),
    true,
  );
  assert.equal(signal.aborted, true);
});

test("a duplicate in-flight request id is refused and runs the tool only once", async (t) => {
  const ws = socket();
  let executions = 0;
  let release;
  const { deps: d, directory } = await deps(
    t,
    () =>
      new Promise((resolve) => {
        executions += 1;
        release = () => resolve(JSON.stringify({ value: 1 }));
      }),
  );
  const request = call();
  handleToolRequest(ws, request, d, directory, async () => {});
  await untilSignal(() => executions === 1);
  handleToolRequest(ws, request, d, directory, async () => {});
  await untilSignal(() => ws.sent.length === 1);
  assert.equal(ws.sent[0].isError, true);
  assert.match(ws.sent[0].content[0].text, /MCP_DUPLICATE_REQUEST/);
  assert.equal(executions, 1, "the duplicate never started a second tool call");
  release();
  await untilSignal(() => ws.sent.length === 2);
  assert.equal(ws.sent[1].content[0].text.includes('"value":1'), true);
});

test("a cancel arriving while the browser pin is pending never starts the tool", async (t) => {
  const ws = socket();
  let executeCalls = 0;
  let finishPin;
  const { deps: d, directory } = await deps(t, async () => {
    executeCalls += 1;
    return JSON.stringify({ value: 1 });
  });
  const request = call({ browserId: "browser-1" });
  handleToolRequest(
    ws,
    request,
    d,
    directory,
    () => new Promise((resolve) => (finishPin = resolve)),
  );
  await untilSignal(() => typeof finishPin === "function");
  handleToolRequest(
    ws,
    { kind: "core.tool.cancel", requestId: request.requestId },
    d,
    directory,
    async () => {},
  );
  finishPin();
  await untilSignal(() => ws.sent.length === 1);
  assert.equal(executeCalls, 0);
  assert.match(ws.sent[0].content[0].text, /MCP_REQUEST_CANCELLED/);
});
