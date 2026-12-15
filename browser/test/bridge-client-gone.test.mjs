// A client's cell runs only while that client is alive. When its socket closes, or the pid it
// sent in its hello is gone (Ctrl+C, SIGKILL, a crash), the cell is cancelled in Chrome, its
// hand-off is released and the session's tab claims are dropped — tabs stay open for a later
// client to rebind, but never locked to the dead session.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { Bridge, sessionId } from "../apps/bridge/dist/bridge-server.js";

const TOKEN = "t".repeat(43);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitUntil(condition, label) {
  for (let waited = 0; waited < 1000; waited += 10) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function fakeSocket() {
  const ws = new EventEmitter();
  ws.sent = [];
  ws.readyState = WebSocket.OPEN;
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  const close = () => {
    ws.readyState = WebSocket.CLOSED;
    ws.emit("close");
  };
  ws.close = close;
  ws.terminate = close;
  return ws;
}

function received(ws, kind) {
  return ws.sent.filter((message) => message.kind === kind);
}

/** A bridge with one executor and a live inventory, and the client that drives it. */
function connected(options = {}) {
  const bridge = new Bridge(TOKEN, options.liveness ?? {});
  const executor = fakeSocket();
  bridge.attach(executor, "/graft/v1");
  executor.emit(
    "message",
    JSON.stringify({
      kind: "auth.hello",
      role: "extension-executor",
      connectionGrant: TOKEN,
      clientInstanceId: "c1",
    }),
  );
  executor.emit(
    "message",
    JSON.stringify({
      kind: "browser.inventory.full",
      generation: 1,
      tabs: [
        {
          tabId: 5,
          url: "https://shop.test/",
          target: { tabId: 5, clientInstanceId: "c1", browserRunId: "r", tabIncarnation: "i" },
        },
      ],
    }),
  );
  const client = fakeSocket();
  bridge.attach(client, "/client");
  client.emit(
    "message",
    JSON.stringify({ kind: "hello", token: TOKEN, clientPid: options.clientPid ?? 4242 }),
  );
  return { bridge, executor, client };
}

/** The gone client's session release: claims dropped, no cleanup cell, tabs left open. */
function assertSessionReleased(executor) {
  const [release] = received(executor, "browser.release");
  assert.ok(release, "a browser.release reached the extension");
  assert.equal(release.chatId, sessionId("site-to-api"));
  assert.notEqual(release.reset, true, "a between-calls release keeps the session realm");
  assert.equal(
    received(executor, "browser.code.run").length,
    1,
    "no cleanup cell closes the session's tabs",
  );
}

test("closing the client cancels its running cell and releases its hand-off", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "bridge-gone-"));
  const previous = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.BROWSERKIT_HOME;
    else process.env.BROWSERKIT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { bridge, executor, client } = connected();
  const pending = bridge.run(
    { session: "site-to-api", code: "await new Promise(() => {})", timeoutMs: 60_000 },
    undefined,
    client,
  );
  await waitUntil(() => received(executor, "browser.code.run").length === 1, "the cell to start");
  const [cell] = received(executor, "browser.code.run");
  // The user is being asked to solve a sign-in: the cell's deadline is paused.
  executor.emit(
    "message",
    JSON.stringify({ kind: "browser.code.progress", cellId: cell.cellId, waitingForUser: true }),
  );
  await sleep(0);
  client.readyState = WebSocket.CLOSED;
  client.emit("close");
  const result = await pending;
  assert.match(String(result.error), /CLIENT_GONE/, JSON.stringify(result));
  const [cancel] = received(executor, "browser.code.cancel");
  assert.equal(cancel.cellId, cell.cellId, "the paused hand-off's own cell is cancelled");
  assert.equal(cancel.reset, true);
  // The gone client's session claims are released at once, never left holding its tabs.
  assertSessionReleased(executor);
  await sleep(0);
});

test("a dead client pid cancels the cell even when its socket is still open", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "bridge-pid-"));
  const previous = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.BROWSERKIT_HOME;
    else process.env.BROWSERKIT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  let alive = true;
  const { bridge, executor, client } = connected({
    clientPid: 424242,
    liveness: { alive: () => alive, intervalMs: 5 },
  });
  const pending = bridge.run(
    { session: "site-to-api", code: "await new Promise(() => {})", timeoutMs: 60_000 },
    undefined,
    client,
  );
  await waitUntil(() => received(executor, "browser.code.run").length === 1, "the cell to start");
  const [cell] = received(executor, "browser.code.run");
  alive = false;
  const result = await pending;
  assert.match(String(result.error), /CLIENT_GONE/, JSON.stringify(result));
  assert.equal(client.readyState, WebSocket.CLOSED, "the dead caller's socket is dropped");
  const [cancel] = received(executor, "browser.code.cancel");
  assert.equal(cancel.cellId, cell.cellId);
  assertSessionReleased(executor);
  await sleep(0);
});
