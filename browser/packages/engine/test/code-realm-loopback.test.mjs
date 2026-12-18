// The realm server's `loopbackCdp` operations: the engine's loopback debugger fallback is served
// by the local runtime's own raw CDP handler (the daemon resolves the managed profile's port),
// not by the realm worker. A runtime with no handler answers unavailable honestly.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserRealmServer } from "../dist/code-realm-server.js";

function harness(handler) {
  const server = handler ? new BrowserRealmServer(undefined, handler) : new BrowserRealmServer();
  let onReply;
  const socket = {
    readyState: 1,
    send(text) {
      const frame = JSON.parse(text);
      if (frame.kind === "browser.realm.op.reply") onReply?.(frame);
    },
  };
  const call = (op) =>
    new Promise((resolve) => {
      onReply = resolve;
      server.handle({ kind: "browser.realm.op", opId: "op-1", op }, socket);
    });
  return { server, call };
}

test("loopbackCdp operations are answered by the injected runtime handler", async () => {
  const seen = [];
  let closed = false;
  const handler = async (request) => {
    seen.push(request);
    if (request.action === "probe") return { available: true };
    if (request.action === "command") return { result: { ok: request.method } };
    if (request.action === "release") return { released: true };
    throw new Error("boom");
  };
  handler.close = () => {
    closed = true;
  };
  const { server, call } = harness(handler);
  assert.deepEqual(await call({ kind: "loopbackCdp", action: "probe", tabId: 7, targetId: "T1" }), {
    kind: "browser.realm.op.reply",
    opId: "op-1",
    value: { available: true },
  });
  assert.deepEqual(seen[0], { kind: "loopbackCdp", action: "probe", tabId: 7, targetId: "T1" });
  assert.deepEqual(
    await call({
      kind: "loopbackCdp",
      action: "command",
      tabId: 7,
      targetId: "T1",
      method: "Page.enable",
    }),
    { kind: "browser.realm.op.reply", opId: "op-1", value: { result: { ok: "Page.enable" } } },
  );
  assert.deepEqual(
    await call({ kind: "loopbackCdp", action: "release", tabId: 7, targetId: "T1" }),
    { kind: "browser.realm.op.reply", opId: "op-1", value: { released: true } },
  );
  const failed = await call({ kind: "loopbackCdp", action: "bogus" });
  assert.match(failed.error, /boom/);
  await server.close();
  assert.equal(closed, true, "close() ends the loopback pool");
});

test("a runtime with no loopback handler answers unavailable, never pretends", async () => {
  const { server, call } = harness(undefined);
  assert.deepEqual(await call({ kind: "loopbackCdp", action: "probe", targetId: "T1" }), {
    kind: "browser.realm.op.reply",
    opId: "op-1",
    value: { available: false },
  });
  assert.deepEqual(await call({ kind: "loopbackCdp", action: "release", targetId: "T1" }), {
    kind: "browser.realm.op.reply",
    opId: "op-1",
    value: { released: false },
  });
  const command = await call({
    kind: "loopbackCdp",
    action: "command",
    targetId: "T1",
    method: "Page.enable",
  });
  assert.match(command.error, /LOOPBACK_CDP_UNAVAILABLE/);
});
