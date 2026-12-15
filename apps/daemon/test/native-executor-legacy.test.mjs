// A pre-slim-down extension still sends removed core.* messages (core.attention.watch lands
// before any heartbeat). The daemon answers those with reload:true in the heartbeat-ack shape
// instead of closing the socket 1008, so the old extension reloads itself; every other unknown
// message keeps the hard close. Pure node: no socket, no browser.
import assert from "node:assert/strict";
import test from "node:test";
import { legacyCoreReloadReply } from "../dist/native-executor-messages.js";

const executor = {
  clientInstanceId: "11111111-1111-4111-8111-111111111111",
  browserRunId: "22222222-2222-4222-8222-222222222222",
};

test("a legacy core.attention.watch gets a reload:true ack, not a close", () => {
  const reply = legacyCoreReloadReply({ kind: "core.attention.watch" }, executor);
  assert.deepEqual(reply, {
    kind: "browser.executor.heartbeat.ack",
    clientInstanceId: executor.clientInstanceId,
    browserRunId: executor.browserRunId,
    reload: true,
  });
});

test("any other removed core.* message reloads the same way", () => {
  for (const kind of ["core.attention.read", "core.attention.claim", "core.something.new"]) {
    const reply = legacyCoreReloadReply({ kind }, executor);
    assert.equal(reply?.reload, true, kind);
    assert.equal(reply?.kind, "browser.executor.heartbeat.ack", kind);
  }
});

test("non-core and malformed messages get no reload reply (the 1008 close still applies)", () => {
  for (const candidate of [
    { kind: "definitely.unknown-kind", hello: "world" },
    { kind: "browser.executor.heartbeat" },
    { kind: "coreclient.watch" },
    { kind: 42 },
    {},
    null,
    "core.attention.watch",
    7,
  ]) {
    assert.equal(legacyCoreReloadReply(candidate, executor), null, JSON.stringify(candidate));
  }
});
