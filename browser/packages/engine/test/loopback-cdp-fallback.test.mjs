// The engine side of the loopback CDP fallback: when another extension's frame blocks attach,
// the engine probes the local runtime over its existing link and, only when the runtime answers
// that a loopback endpoint is available, routes that tab's debugger commands through it.
import assert from "node:assert/strict";
import test from "node:test";

const { bindRealmSocket, handleRealmFrame } = await import("../dist/code-realm-link.js");
const { useLoopback, leaveLoopback, loopbackActive, loopbackCommand, loopbackClick } =
  await import("../dist/native-browser-loopback.js");

globalThis.chrome = {
  debugger: {
    getTargets: async () => [{ id: "TARGET-1", tabId: 7, type: "page", attached: false }],
  },
};

function link(answer) {
  const sent = [];
  const socket = {
    readyState: 1,
    send(text) {
      const frame = JSON.parse(text);
      sent.push(frame);
      if (frame.kind !== "browser.realm.op") return;
      const reply = answer(frame.op);
      setImmediate(() =>
        handleRealmFrame(
          socket,
          { kind: "browser.realm.op.reply", opId: frame.opId, ...reply },
          async () => ({}),
        ),
      );
    },
  };
  bindRealmSocket(socket);
  return sent;
}

test("a runtime with a loopback endpoint is entered, commands route through it, and release closes it", async () => {
  const calls = [];
  const sent = link((op) => {
    calls.push(op);
    if (op.action === "probe") return { value: { available: true } };
    if (op.action === "command") return { value: { result: { echoed: op.method } } };
    if (op.action === "release") return { value: { released: true } };
    return { error: "unexpected" };
  });
  assert.equal(await useLoopback(7), true);
  assert.equal(loopbackActive(7), true);
  assert.deepEqual(calls[0], {
    kind: "loopbackCdp",
    action: "probe",
    tabId: 7,
    targetId: "TARGET-1",
  });
  const result = await loopbackCommand(7, "Runtime.evaluate", { expression: "1 + 1" });
  assert.deepEqual(result, { echoed: "Runtime.evaluate" });
  assert.equal(calls[1].method, "Runtime.evaluate");
  assert.deepEqual(calls[1].params, { expression: "1 + 1" });
  await loopbackClick(7, { x: 12, y: 34 });
  assert.deepEqual(
    calls.slice(2).map((op) => op.params.type),
    ["mouseMoved", "mousePressed", "mouseReleased"],
  );
  assert.equal(calls[2].params.button, undefined);
  assert.equal(calls[3].params.button, "left");
  leaveLoopback(7);
  assert.equal(loopbackActive(7), false);
  assert.equal(sent.at(-1).op.action, "release");
  assert.equal(sent.at(-1).op.targetId, "TARGET-1");
});

test("a stock Chrome or a runtime without a handler answers unavailable and never throws", async () => {
  link(() => ({ value: { available: false } }));
  assert.equal(await useLoopback(7), false);
  assert.equal(loopbackActive(7), false);
  link(() => ({ error: "LOOPBACK_CDP_UNAVAILABLE: no handler" }));
  assert.equal(await useLoopback(7), false);
  assert.equal(loopbackActive(7), false);
});

test("a tab with no page target never probes the runtime", async () => {
  const sent = link(() => ({ value: { available: true } }));
  globalThis.chrome.debugger.getTargets = async () => [];
  try {
    assert.equal(await useLoopback(7), false);
    assert.equal(sent.length, 0);
  } finally {
    globalThis.chrome.debugger.getTargets = async () => [
      { id: "TARGET-1", tabId: 7, type: "page", attached: false },
    ];
  }
});

test("a command without an active fallback refuses honestly", async () => {
  link(() => ({ value: { available: false } }));
  await assert.rejects(loopbackCommand(7, "Runtime.evaluate", {}), /LOOPBACK_CDP_UNAVAILABLE/);
});
