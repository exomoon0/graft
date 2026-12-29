/* global AbortController, AbortSignal */
// `graft repl` runs browser code through the daemon with no model behind it: page.act /
// page.observe / page.extract answer NEEDS_MODEL, exactly as a plain browserkit CLI cell does.
// The slim daemon has no model host to pass in, so that honest answer is the only lane.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { cliCall, handleBrowserRun } from "../dist/core-browser.js";

const PAGE = '[30] textbox "Email"\n[31] checkbox "I agree"';

test("a CLI cell with no model host keeps the honest NEEDS_MODEL answer", async () => {
  const call = cliCall("chat-cli", "/tmp/graft-cli-workspace");
  await assert.rejects(
    () =>
      call({
        locate: {
          instruction: "click Continue",
          url: "https://example.com/",
          page: PAGE,
          mode: "act",
        },
      }),
    /NEEDS_MODEL/,
  );
});

test("cliCall passes the cell signal to mcp.* requests", async () => {
  const controller = new AbortController();
  let seen;
  const bridge = {
    list(signal) {
      seen = signal;
      return Promise.resolve({ servers: [] });
    },
    call() {
      throw new Error("not called");
    },
  };
  const call = cliCall(
    "chat-cli",
    "/tmp/graft-cli-workspace",
    bridge,
    undefined,
    controller.signal,
  );
  await call({ mcp: { list: true } });
  assert.ok(seen instanceof AbortSignal);
  controller.abort();
  assert.equal(seen.aborted, true, "cancelling the cell aborts the MCP request");
});

test("a completed browser run cancels an MCP host call still in flight", async () => {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.sent = [];
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  let hostSignal;
  const bridge = {
    list(signal) {
      hostSignal = signal;
      return new Promise(() => {});
    },
    call() {
      throw new Error("not called");
    },
  };
  const browser = {
    execute(_chatId, _id, raw) {
      const pending = raw.codeCell.onCall({ mcp: { list: true } });
      void pending.catch(() => undefined);
      return Promise.resolve(
        JSON.stringify({
          error: "TIMEOUT: browser code exceeded its deadline",
          steps: [],
          opened: [],
        }),
      );
    },
  };
  const requestId = randomUUID();
  assert.equal(
    handleBrowserRun(
      ws,
      { kind: "core.browser.run", requestId, session: "s", code: "await mcp.list()" },
      browser,
      "/tmp",
      bridge,
    ),
    true,
  );
  for (let i = 0; i < 100 && !(hostSignal?.aborted && ws.sent.length); i++)
    await new Promise((done) => setTimeout(done, 5));
  assert.equal(ws.sent[0].requestId, requestId);
  assert.equal(hostSignal.aborted, true);
});

test("handleBrowserRun omits space so Chrome's tabMode decides tab placement", async () => {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.sent = [];
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  let seenCodeCell;
  const browser = {
    execute(_chatId, _id, raw) {
      seenCodeCell = raw.codeCell;
      return Promise.resolve(JSON.stringify({ value: "ok", steps: [], opened: [] }));
    },
  };
  const requestId = randomUUID();
  assert.equal(
    handleBrowserRun(
      ws,
      { kind: "core.browser.run", requestId, session: "cli", code: "return 'ok'" },
      browser,
      "/tmp",
    ),
    true,
  );
  for (let i = 0; i < 100 && !ws.sent.length; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(ws.sent[0].requestId, requestId);
  assert.equal(ws.sent[0].value, "ok");
  assert.equal(seenCodeCell.ownerTitle, "Session · cli");
  assert.equal(
    "space" in seenCodeCell,
    false,
    "CLI/remote browser runs must not force space: 'window' over Chrome's tabMode",
  );
});
