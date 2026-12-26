// P0.2/P1.7 explicit Verified / Failed / Outcome unknown receipts on the SDK and MCP surfaces.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect as sdkConnect } from "../dist/sdk.js";
import { startMcpServer } from "../dist/mcp.js";
import { startFakeDaemon } from "./fake-daemon.mjs";

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function setup(t, result) {
  const home = await mkdtemp(join(tmpdir(), "graft-exec-receipts-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const data = join(home, "data");
  setEnv(t, "GRAFT_DATA_DIR", data);
  const daemon = await startFakeDaemon(data, {
    results: { "core.browser.run": result, "core.tool.call": result },
  });
  t.after(() => daemon.close());
  return { home, data, daemon };
}

test("SDK eval exposes an explicit verified or outcome-unknown receipt on lastReceipt", async (t) => {
  const ok = await setup(t, { kind: "core.browser.result", value: "ok" });
  const client = await sdkConnect();
  assert.equal(await client.eval("return 'ok'"), "ok");
  assert.equal(client.lastReceipt.status, "verified");
  assert.equal(client.lastReceipt.surface, "sdk");
  assert.equal(client.lastReceipt.operation, "browser_code");
  assert.equal(client.lastReceipt.guarantee, "structured_outcome");
  client.close();
  await ok.daemon.close();

  const unknown = await setup(t, {
    kind: "core.browser.result",
    error: "OUTCOME_UNKNOWN: the socket dropped after the write",
  });
  const second = await sdkConnect();
  await assert.rejects(() => second.eval("return 1"), /OUTCOME_UNKNOWN/);
  assert.equal(second.lastReceipt.status, "outcome_unknown");
  second.close();
  await unknown.daemon.close();

  const failed = await setup(t, {
    kind: "core.browser.result",
    error: "refused: forbidden field",
  });
  const third = await sdkConnect();
  await assert.rejects(() => third.eval("return 1"), /refused/);
  assert.equal(third.lastReceipt.status, "failed");
  third.close();
  await failed.daemon.close();
});

test("MCP browser_action result carries an explicit checked-receipt verdict", async (t) => {
  const actionReceipt = {
    effect: "confirmed",
    outcome: "changed",
    verification: "satisfied",
  };
  const fx = await setup(t, {
    kind: "core.tool.result",
    content: [{ type: "text", text: JSON.stringify(actionReceipt) }],
    isError: false,
  });
  const sent = [];
  const server = await startMcpServer({ surface: "code" }, (message) => sent.push(message));
  try {
    await server.receive(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "browser_action",
          arguments: { action: "click", selector: "#save" },
        },
      },
      (message) => sent.push(message),
    );
    for (let i = 0; i < 100 && !sent.some((message) => message.id === 1); i++)
      await new Promise((done) => setTimeout(done, 10));
    const result = sent.find((message) => message.id === 1).result;
    assert.equal(result.executionReceipt.status, "verified");
    assert.equal(result.executionReceipt.surface, "mcp");
    assert.equal(result.executionReceipt.operation, "browser.action");
    assert.equal(result.executionReceipt.guarantee, "checked_receipt");
  } finally {
    await server.close();
    await fx.daemon.close();
  }
});

test("MCP browser_action forwards its timeoutMs to the daemon browser_code call", async (t) => {
  const fx = await setup(t, {
    kind: "core.tool.result",
    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    isError: false,
  });
  const sent = [];
  const server = await startMcpServer({ surface: "code" }, (message) => sent.push(message));
  try {
    await server.receive(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "browser_action",
          arguments: { action: "wait", text: "1000", timeoutMs: 123_000 },
        },
      },
      (message) => sent.push(message),
    );
    for (
      let i = 0;
      i < 100 && !fx.daemon.messages.some((message) => message.kind === "core.tool.call");
      i++
    )
      await new Promise((done) => setTimeout(done, 10));
    const call = fx.daemon.messages.find(
      (message) => message.kind === "core.tool.call" && message.tool === "browser_code",
    );
    assert.ok(call, "browser_action reached core.tool.call");
    assert.equal(call.arguments.timeoutMs, 123_000);
    assert.match(call.arguments.code, /waitForTimeout/);
  } finally {
    await server.close();
    await fx.daemon.close();
  }
});
