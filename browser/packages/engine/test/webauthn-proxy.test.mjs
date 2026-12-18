// Deterministic tests for the opt-in chrome.webAuthenticationProxy relay manager. A fake proxy
// port records attach/detach and completion calls; no real WebAuthn ceremony or credential runs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  WebAuthnProxyManager,
  WEBAUTHN_PROXY_CAPABILITY,
  WEBAUTHN_PROXY_KEY,
} from "../dist/native-browser-webauthn-proxy.js";

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

function fakeApi(overrides = {}) {
  const calls = { attach: 0, detach: 0, create: [], get: [], isUvpaa: [] };
  const api = {
    calls,
    attach: async () => {
      calls.attach += 1;
      return overrides.attach;
    },
    detach: async () => {
      calls.detach += 1;
    },
    completeCreateRequest: async (details) => {
      calls.create.push(details);
    },
    completeGetRequest: async (details) => {
      calls.get.push(details);
    },
    completeIsUvpaaRequest: async (details) => {
      calls.isUvpaa.push(details);
    },
    onCreateRequest: event(),
    onGetRequest: event(),
    onIsUvpaaRequest: event(),
    onRequestCanceled: event(),
  };
  return api;
}

function ids() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("opt-out does not attach; enabling attaches once and reports status", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({ api, generateId: ids(), send: (f) => !!sent.push(f) });
  assert.equal(WEBAUTHN_PROXY_KEY, "graftWebAuthenticationProxy");
  assert.equal(WEBAUTHN_PROXY_CAPABILITY, "webauthn-proxy-v1");
  await manager.connect((frame) => !!sent.push(frame));
  assert.equal(api.calls.attach, 0);
  assert.equal(manager.status().enabled, false);
  assert.equal(manager.status().supported, true);
  assert.equal(sent.at(-1).kind, "browser.webauthn.status");
  assert.equal(sent.at(-1).supported, true);

  await manager.setEnabled(true, (frame) => !!sent.push(frame));
  assert.equal(api.calls.attach, 1);
  assert.equal(manager.status().attached, true);
  // Asking again while already attached never attaches twice (Chrome allows one attacher).
  await manager.setEnabled(true);
  assert.equal(api.calls.attach, 1);
  assert.equal(sent.at(-1).attached, true);

  await manager.setEnabled(false);
  assert.equal(api.calls.detach, 1);
  assert.equal(manager.status().attached, false);
  assert.equal(api.onCreateRequest.listeners.size, 0);
});

test("unsupported browser never attaches and reports supported false", async () => {
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api: null,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.setEnabled(true, (frame) => !!sent.push(frame));
  assert.equal(manager.status().supported, false);
  assert.equal(manager.status().attached, false);
  assert.equal(sent.at(-1).kind, "browser.webauthn.status");
  assert.equal(sent.at(-1).supported, false);
});

test("attach failures are recorded as errors and never leave attached true", async () => {
  const api = fakeApi({ attach: "Another extension is already attached" });
  const manager = new WebAuthnProxyManager({ api, generateId: ids(), send: () => true });
  await manager.connect(() => true);
  await manager.setEnabled(true);
  assert.equal(manager.status().attached, false);
  assert.match(manager.status().error, /already attached/);

  const failing = fakeApi();
  failing.attach = async () => {
    throw new Error("permission missing");
  };
  const other = new WebAuthnProxyManager({ api: failing, generateId: ids(), send: () => true });
  await other.connect(() => true);
  await other.setEnabled(true);
  assert.equal(other.status().attached, false);
  assert.match(other.status().error, /permission missing/);
});

test("concurrent enables share one attach call", async () => {
  let release;
  const api = fakeApi();
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  api.attach = async () => {
    api.calls.attach += 1;
    await pending;
  };
  const manager = new WebAuthnProxyManager({ api, generateId: ids(), send: () => true });
  await manager.connect(() => true);
  const first = manager.setEnabled(true);
  const second = manager.setEnabled(true);
  await tick();
  release();
  await Promise.all([first, second]);
  assert.equal(api.calls.attach, 1);
  assert.equal(manager.status().attached, true);
});

test("create, get and isUvpaa requests round-trip through the local client", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);
  assert.equal(manager.status().pending, 0);

  api.onCreateRequest.emit({ requestId: 11, requestDetailsJson: '{"publicKey":{}}' });
  const createFrame = sent.find((f) => f.kind === "browser.webauthn.request");
  assert.equal(createFrame.operation, "create");
  assert.equal(createFrame.requestDetailsJson, '{"publicKey":{}}');
  assert.equal(manager.status().pending, 1);
  assert.equal(
    manager.handleResult({
      kind: "native.webauthn.result",
      requestId: createFrame.requestId,
      ok: true,
      responseJson: '{"id":"cred-1"}',
    }),
    true,
  );
  await tick();
  assert.deepEqual(api.calls.create, [{ requestId: 11, responseJson: '{"id":"cred-1"}' }]);
  assert.equal(manager.status().pending, 0);

  api.onGetRequest.emit({
    requestId: 12,
    requestDetailsJson: '{"publicKey":{"allowCredentials":[]}}',
  });
  const getFrame = sent.filter((f) => f.kind === "browser.webauthn.request").at(-1);
  assert.equal(getFrame.operation, "get");
  manager.handleResult({
    kind: "native.webauthn.result",
    requestId: getFrame.requestId,
    ok: true,
    responseJson: '{"id":"cred-2"}',
  });
  await tick();
  assert.deepEqual(api.calls.get, [{ requestId: 12, responseJson: '{"id":"cred-2"}' }]);

  api.onIsUvpaaRequest.emit({ requestId: 13 });
  const uvpaaFrame = sent.filter((f) => f.kind === "browser.webauthn.request").at(-1);
  assert.equal(uvpaaFrame.operation, "isUvpaa");
  assert.equal("requestDetailsJson" in uvpaaFrame, false);
  manager.handleResult({
    kind: "native.webauthn.result",
    requestId: uvpaaFrame.requestId,
    ok: true,
    isUvpaa: true,
  });
  await tick();
  assert.deepEqual(api.calls.isUvpaa, [{ requestId: 13, isUvpaa: true }]);
  assert.equal(manager.status().pending, 0);
});

test("local errors and malformed results complete with a DOMException-like error", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);

  api.onGetRequest.emit({ requestId: 21, requestDetailsJson: "{}" });
  const first = sent.filter((f) => f.kind === "browser.webauthn.request").at(-1);
  manager.handleResult({
    kind: "native.webauthn.result",
    requestId: first.requestId,
    ok: false,
    error: { name: "NotAllowedError", message: "user declined" },
  });
  await tick();
  assert.deepEqual(api.calls.get.at(-1), {
    requestId: 21,
    error: { name: "NotAllowedError", message: "user declined" },
  });

  api.onCreateRequest.emit({ requestId: 22, requestDetailsJson: "{}" });
  const second = sent.filter((f) => f.kind === "browser.webauthn.request").at(-1);
  assert.equal(
    manager.handleResult({
      kind: "native.webauthn.result",
      requestId: second.requestId,
      ok: true,
      responseJson: 42,
    }),
    false,
  );
  assert.equal(manager.status().pending, 1);
  manager.handleResult({
    kind: "native.webauthn.result",
    requestId: second.requestId,
    ok: true,
    responseJson: "{}",
  });
  await tick();
  assert.deepEqual(api.calls.create.at(-1), { requestId: 22, responseJson: "{}" });
  assert.equal(manager.status().pending, 0);

  assert.equal(manager.handleResult({ kind: "not-a-frame" }), false);
  assert.equal(
    manager.handleResult({
      kind: "native.webauthn.result",
      requestId: "11111111-1111-4111-8111-111111111111",
      ok: true,
      responseJson: "{}",
    }),
    true,
  );
});

test("cancellation clears the pending request and ignores a late result", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);
  api.onGetRequest.emit({ requestId: 31, requestDetailsJson: "{}" });
  const request = sent.filter((f) => f.kind === "browser.webauthn.request").at(-1);
  api.onRequestCanceled.emit(31);
  assert.equal(manager.status().pending, 0);
  const cancel = sent.filter((f) => f.kind === "browser.webauthn.cancel").at(-1);
  assert.equal(cancel.requestId, request.requestId);
  assert.equal(api.calls.get.length, 0);
  manager.handleResult({
    kind: "native.webauthn.result",
    requestId: request.requestId,
    ok: true,
    responseJson: "{}",
  });
  await tick();
  assert.equal(api.calls.get.length, 0);
});

test("timeout cancels the local client and completes the page request", async () => {
  const api = fakeApi();
  const sent = [];
  let timer;
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    timeoutMs: 5000,
    setTimer: (callback, ms) => {
      timer = { callback, ms };
      return timer;
    },
    clearTimer: () => {
      timer = undefined;
    },
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);
  api.onCreateRequest.emit({ requestId: 41, requestDetailsJson: "{}" });
  assert.equal(timer.ms, 5000);
  timer.callback();
  await tick();
  assert.equal(manager.status().pending, 0);
  assert.equal(
    sent.some((f) => f.kind === "browser.webauthn.cancel"),
    true,
  );
  assert.equal(api.calls.create.at(-1).requestId, 41);
  assert.equal(api.calls.create.at(-1).error.name, "NotAllowedError");
});

test("disconnect detaches and fails pending ceremonies instead of hanging pages", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);
  api.onGetRequest.emit({ requestId: 51, requestDetailsJson: "{}" });
  manager.disconnect();
  await tick();
  assert.equal(api.calls.detach, 1);
  assert.equal(manager.status().attached, false);
  assert.equal(manager.status().pending, 0);
  assert.equal(api.calls.get.at(-1).requestId, 51);
  assert.equal(api.calls.get.at(-1).error.name, "AbortError");
  // Requests that arrive after disconnect fail immediately with NotAllowedError.
  api.onGetRequest.emit({ requestId: 52, requestDetailsJson: "{}" });
  await tick();
  assert.equal(api.calls.get.at(-1).requestId, 52);
  assert.equal(api.calls.get.at(-1).error.name, "NotAllowedError");
});

test("a failed send completes the request instead of leaving it pending", async () => {
  const api = fakeApi();
  const manager = new WebAuthnProxyManager({ api, generateId: ids(), send: () => false });
  await manager.connect(() => false);
  await manager.setEnabled(true);
  api.onCreateRequest.emit({ requestId: 61, requestDetailsJson: "{}" });
  await tick();
  assert.equal(manager.status().pending, 0);
  assert.equal(api.calls.create.at(-1).requestId, 61);
  assert.equal(api.calls.create.at(-1).error.name, "NotAllowedError");
});

test("duplicate proxy request ids are ignored and unknown cancellations do nothing", async () => {
  const api = fakeApi();
  const sent = [];
  const manager = new WebAuthnProxyManager({
    api,
    generateId: ids(),
    send: (f) => !!sent.push(f),
  });
  await manager.connect((frame) => !!sent.push(frame));
  await manager.setEnabled(true);
  api.onGetRequest.emit({ requestId: 71, requestDetailsJson: "{}" });
  api.onGetRequest.emit({ requestId: 71, requestDetailsJson: "{}" });
  assert.equal(manager.status().pending, 1);
  assert.equal(sent.filter((f) => f.kind === "browser.webauthn.request").length, 1);
  api.onRequestCanceled.emit(999);
  assert.equal(manager.status().pending, 1);
  assert.equal(sent.filter((f) => f.kind === "browser.webauthn.cancel").length, 0);
  manager.disconnect();
  await tick();
  assert.equal(manager.status().pending, 0);
});
