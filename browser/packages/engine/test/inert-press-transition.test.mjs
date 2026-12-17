// A press that the page never received while the tab is alive: when a dialog opened or the
// target became inert mid-step, report TARGET_BLOCKED (re-read the active dialog) instead of a
// false TARGET_LOST. A genuine missed press with no dialog/inert stays TARGET_LOST.
import assert from "node:assert/strict";
import test from "node:test";

const calls = [];
let missState = { inert: false, dialog: false };

function sink() {
  return { addListener() {}, removeListener() {}, hasListener: () => false };
}

function sendCommand(_debuggee, method, params) {
  calls.push({ method, params });
  if (method === "Page.getFrameTree")
    return Promise.resolve({ frameTree: { frame: { id: "frame" } } });
  if (method === "Page.createIsolatedWorld") return Promise.resolve({ executionContextId: 3 });
  if (method === "DOM.resolveNode") return Promise.resolve({ object: { objectId: "obj" } });
  if (method === "Runtime.callFunctionOn") {
    const source = String(params?.functionDeclaration ?? "");
    if (source.includes("requestAnimationFrame"))
      return Promise.resolve({ result: { value: true } });
    if (source.includes("probe.rec.seen")) return Promise.resolve({ result: { value: false } });
    if (source.includes("dialog[open]")) return Promise.resolve({ result: { value: missState } });
    return Promise.resolve({ result: { value: true } });
  }
  if (method === "Runtime.releaseObject") return Promise.resolve({});
  if (method === "Input.dispatchMouseEvent") return Promise.resolve({});
  return Promise.resolve({});
}

globalThis.chrome = {
  debugger: {
    sendCommand,
    attach: async () => undefined,
    detach: async () => undefined,
    getTargets: async () => [],
    onDetach: sink(),
    onEvent: sink(),
  },
  tabs: {
    get: async () => ({ id: 3, url: "https://example.test/" }),
    onRemoved: sink(),
    onReplaced: sink(),
    onActivated: sink(),
    onUpdated: sink(),
    onCreated: sink(),
    onAttached: sink(),
  },
  runtime: { id: "own-extension-id" },
};

const { pressConfirmed } = await import("../dist/native-browser-press-probe.js");

test("a missed press while a dialog opened reports TARGET_BLOCKED, not TARGET_LOST", async () => {
  missState = { inert: false, dialog: true };
  const target = { debuggee: { tabId: 3 }, backendNodeId: 42 };
  const error = await pressConfirmed({ tabId: 3 }, { x: 10, y: 20 }, target).then(
    () => undefined,
    (caught) => caught,
  );
  assert.equal(error?.message, "TARGET_BLOCKED");
  assert.match(error.detail, /dialog/i);
  assert.match(error.detail, /tab is still open/i);
  assert.doesNotMatch(error.detail, /TARGET_LOST/);
});

test("a missed press while the target became inert names the inert transition", async () => {
  missState = { inert: true, dialog: false };
  const target = { debuggee: { tabId: 3 }, backendNodeId: 42 };
  const error = await pressConfirmed({ tabId: 3 }, { x: 10, y: 20 }, target).then(
    () => undefined,
    (caught) => caught,
  );
  assert.equal(error?.message, "TARGET_BLOCKED");
  assert.match(error.detail, /inert/i);
  assert.match(error.detail, /bu\.state\(\)/);
});

test("a missed press with no dialog or inert transition stays TARGET_LOST", async () => {
  missState = { inert: false, dialog: false };
  const target = { debuggee: { tabId: 3 }, backendNodeId: 42 };
  await assert.rejects(
    pressConfirmed({ tabId: 3 }, { x: 10, y: 20 }, target),
    /TARGET_LOST: the page never received the press/,
  );
});
