// The SDK's adBlock option (connect and per-eval) and GRAFT_AD_BLOCK=0 env opt-out reach the
// daemon's core.browser.run request. Pure node with an in-process stand-in server.
import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer } from "ws";
import { connect } from "../dist/sdk.js";

async function startDaemon(t) {
  const requests = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "core.hello") {
        socket.send(JSON.stringify({ kind: "core.ready" }));
        return;
      }
      if (message.kind === "core.browser.run") {
        requests.push(message);
        socket.send(
          JSON.stringify({ kind: "core.browser.result", requestId: message.requestId, value: 1 }),
        );
      }
    });
  });
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${server.address().port}/core/v1`, requests };
}

test("SDK connect and eval forward adBlock:false and omit it by default", async (t) => {
  const previous = process.env.GRAFT_AD_BLOCK;
  delete process.env.GRAFT_AD_BLOCK;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_AD_BLOCK;
    else process.env.GRAFT_AD_BLOCK = previous;
  });
  const daemon = await startDaemon(t);
  const plain = await connect({ daemonUrl: daemon.url, token: "test-token" });
  try {
    await plain.eval("return 1");
    assert.equal("adBlock" in daemon.requests.at(-1), false);
  } finally {
    plain.close();
  }
  const optedOut = await connect({ daemonUrl: daemon.url, token: "test-token", adBlock: false });
  try {
    await optedOut.eval("return 1");
    assert.equal(daemon.requests.at(-1).adBlock, false);
    await optedOut.eval("return 1", { adBlock: true });
    assert.equal(daemon.requests.at(-1).adBlock, true);
  } finally {
    optedOut.close();
  }
});

test("GRAFT_AD_BLOCK=0 opts every SDK run out unless an eval overrides it", async (t) => {
  const previous = process.env.GRAFT_AD_BLOCK;
  process.env.GRAFT_AD_BLOCK = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_AD_BLOCK;
    else process.env.GRAFT_AD_BLOCK = previous;
  });
  const daemon = await startDaemon(t);
  const client = await connect({ daemonUrl: daemon.url, token: "test-token" });
  try {
    await client.eval("return 1");
    assert.equal(daemon.requests.at(-1).adBlock, false);
  } finally {
    client.close();
  }
});
