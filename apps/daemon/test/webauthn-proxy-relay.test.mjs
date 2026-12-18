// Deterministic tests for the daemon-side WebAuthn proxy relay and capability matrix. Fake
// sockets capture frames; no browser, WebSocket server or real credential ceremony is involved.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CoreWebAuthnRequestSchema,
  NativeWebAuthnResultSchema,
  detectRemoteSigninCapabilities,
} from "@graft/protocol";
import { WebAuthnProxyRelay } from "../dist/webauthn-proxy-relay.js";
import { handleCoreSigninCapabilities } from "../dist/core-signin-capabilities.js";
import { webAuthnRelay } from "../dist/webauthn-proxy-relay.js";

const extRequestId = "11111111-1111-4111-8111-111111111111";
const extRequestId2 = "22222222-2222-4222-8222-222222222222";
const extRequestId3 = "33333333-3333-4333-8333-333333333333";

function socket() {
  return {
    readyState: 1,
    sent: [],
    send(data) {
      this.sent.push(JSON.parse(String(data)));
    },
    close() {
      this.readyState = 3;
    },
  };
}

function ids() {
  let n = 0;
  return () => `44444444-4444-4444-8444-${String(++n).padStart(12, "0")}`;
}

function request(operation = "get", requestId = extRequestId) {
  return {
    kind: "browser.webauthn.request",
    requestId,
    operation,
    ...(operation === "isUvpaa" ? {} : { requestDetailsJson: '{"publicKey":{}}' }),
  };
}

test("a request reaches the local client and its response returns to the extension", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const client = socket();
  const other = socket();
  relay.registerClient(client);
  relay.registerClient(other);
  assert.equal(relay.handleExecutorFrame(extension, request("create")), true);
  assert.equal(relay.pendingCount(), 1);
  const forwarded = client.sent[0];
  assert.equal(CoreWebAuthnRequestSchema.parse(forwarded).operation, "create");
  assert.equal(forwarded.requestDetailsJson, '{"publicKey":{}}');
  assert.deepEqual(other.sent[0], forwarded);
  assert.equal(
    relay.handleClientFrame(client, {
      kind: "core.webauthn.response",
      relayId: forwarded.relayId,
      responseJson: '{"id":"cred"}',
    }),
    true,
  );
  const result = NativeWebAuthnResultSchema.parse(extension.sent.at(-1));
  assert.equal(result.requestId, extRequestId);
  assert.equal(result.ok, true);
  assert.equal(result.responseJson, '{"id":"cred"}');
  assert.equal(relay.pendingCount(), 0);
  assert.equal(other.sent.at(-1).kind, "core.webauthn.cancel");
  assert.equal(other.sent.at(-1).reason, "handled");
  // A duplicate/late response from another client is ignored.
  assert.equal(
    relay.handleClientFrame(other, {
      kind: "core.webauthn.response",
      relayId: forwarded.relayId,
      responseJson: '{"id":"late"}',
    }),
    true,
  );
  assert.equal(extension.sent.length, 1);
});

test("isUvpaa round-trips its boolean and rejects mismatched response shapes", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const client = socket();
  relay.registerClient(client);
  relay.handleExecutorFrame(extension, request("isUvpaa", extRequestId));
  const forwarded = client.sent[0];
  assert.equal("requestDetailsJson" in forwarded, false);
  relay.handleClientFrame(client, {
    kind: "core.webauthn.response",
    relayId: forwarded.relayId,
    isUvpaa: true,
  });
  assert.deepEqual(
    { ok: extension.sent[0].ok, isUvpaa: extension.sent[0].isUvpaa },
    { ok: true, isUvpaa: true },
  );

  relay.handleExecutorFrame(extension, request("isUvpaa", extRequestId2));
  const second = client.sent.at(-1);
  relay.handleClientFrame(client, {
    kind: "core.webauthn.response",
    relayId: second.relayId,
    responseJson: "{}",
  });
  const bad = extension.sent.at(-1);
  assert.equal(bad.requestId, extRequestId2);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.name, "NotAllowedError");
  assert.equal(relay.pendingCount(), 0);
});

test("without a connected local client the request fails immediately", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  assert.equal(relay.handleExecutorFrame(extension, request("get")), true);
  assert.equal(relay.pendingCount(), 0);
  assert.equal(extension.sent.length, 1);
  assert.equal(extension.sent[0].requestId, extRequestId);
  assert.equal(extension.sent[0].ok, false);
  assert.equal(extension.sent[0].error.name, "NotAllowedError");
  assert.match(extension.sent[0].error.message, /No local Graft client/);
});

test("invalid extension frames are not consumed and malformed requests are rejected", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  assert.equal(relay.handleExecutorFrame(extension, { kind: "other" }), false);
  assert.equal(
    relay.handleExecutorFrame(extension, { ...request("get"), requestId: "nope" }),
    false,
  );
  assert.equal(
    relay.handleExecutorFrame(extension, {
      kind: "browser.webauthn.request",
      requestId: extRequestId,
      operation: "isUvpaa",
      requestDetailsJson: "{}",
    }),
    false,
  );
  assert.equal(extension.sent.length, 0);
});

test("extension cancellation notifies the local client and drops the pending entry", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const client = socket();
  relay.registerClient(client);
  relay.handleExecutorFrame(extension, request("get"));
  const forwarded = client.sent[0];
  assert.equal(
    relay.handleExecutorFrame(extension, {
      kind: "browser.webauthn.cancel",
      requestId: extRequestId,
    }),
    true,
  );
  assert.equal(relay.pendingCount(), 0);
  const cancel = client.sent.at(-1);
  assert.equal(cancel.kind, "core.webauthn.cancel");
  assert.equal(cancel.relayId, forwarded.relayId);
  assert.equal(cancel.reason, "extension-canceled");
  relay.handleClientFrame(client, {
    kind: "core.webauthn.response",
    relayId: forwarded.relayId,
    responseJson: "{}",
  });
  assert.equal(extension.sent.length, 0);
});

test("timeout fails the extension request and cancels the local client", () => {
  const timers = [];
  const relay = new WebAuthnProxyRelay({
    generateId: ids(),
    timeoutMs: 120000,
    setTimer: (callback, ms) => {
      timers.push({ callback, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
  });
  const extension = socket();
  const client = socket();
  relay.registerClient(client);
  relay.handleExecutorFrame(extension, request("get"));
  assert.equal(timers[0].ms, 120000);
  timers[0].callback();
  assert.equal(relay.pendingCount(), 0);
  assert.equal(extension.sent.at(-1).requestId, extRequestId);
  assert.equal(extension.sent.at(-1).ok, false);
  assert.equal(extension.sent.at(-1).error.name, "NotAllowedError");
  assert.match(extension.sent.at(-1).error.message, /timed out/);
  assert.equal(client.sent.at(-1).kind, "core.webauthn.cancel");
  assert.equal(client.sent.at(-1).reason, "timeout");
});

test("extension disconnect cancels its pending local ceremonies; status clears", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const client = socket();
  relay.registerClient(client);
  relay.handleExecutorFrame(extension, {
    kind: "browser.webauthn.status",
    enabled: true,
    attached: true,
    supported: true,
  });
  relay.handleExecutorFrame(extension, request("get"));
  relay.executorClosed(extension);
  assert.equal(relay.pendingCount(), 0);
  assert.equal(client.sent.at(-1).kind, "core.webauthn.cancel");
  assert.equal(client.sent.at(-1).reason, "extension-disconnected");
  assert.deepEqual(relay.executorEnvironment([extension]), {
    executorCount: 1,
    webAuthnProxySupported: false,
    webAuthnProxyEnabled: false,
  });
});

test("local client disconnect fails pending requests only when the last client leaves", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const first = socket();
  const second = socket();
  relay.registerClient(first);
  relay.registerClient(second);
  relay.handleExecutorFrame(extension, request("get"));
  relay.clientClosed(first);
  assert.equal(relay.pendingCount(), 1);
  assert.equal(extension.sent.length, 0);
  relay.clientClosed(second);
  assert.equal(relay.pendingCount(), 0);
  assert.equal(extension.sent.at(-1).ok, false);
  assert.equal(extension.sent.at(-1).error.name, "AbortError");
});

test("close fails all pending ceremonies and clears clients/status", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  const client = socket();
  relay.registerClient(client);
  relay.handleExecutorFrame(extension, request("get"));
  relay.close();
  assert.equal(relay.pendingCount(), 0);
  assert.equal(relay.localClientCount(), 0);
  assert.equal(extension.sent.at(-1).error.name, "AbortError");
});

test("capability matrix is honest and runtime detection follows live state", () => {
  const noBrowser = detectRemoteSigninCapabilities({ executorCount: 0, localClients: 1 });
  assert.equal(noBrowser.webauthnProxy.runtime, "no-browser");
  assert.equal(noBrowser.screencast.pageForms, "works");
  assert.equal(noBrowser.screencast.inPageOverlay, "works");
  assert.equal(noBrowser.screencast.extensionPopup, "limited");
  assert.equal(noBrowser.screencast.browserNativeDialogs, "unsupported");
  assert.equal(noBrowser.screencast.osDialogs, "unsupported");
  assert.equal(noBrowser.matrix.find((item) => item.id === "extension-popup").inScreencast, false);
  assert.equal(noBrowser.matrix.find((item) => item.id === "os-dialogs").support, "unsupported");
  assert.equal(
    detectRemoteSigninCapabilities({ executorCount: 1, localClients: 1 }).webauthnProxy.runtime,
    "extension-unsupported",
  );
  assert.equal(
    detectRemoteSigninCapabilities({
      executorCount: 1,
      webAuthnProxySupported: true,
      localClients: 1,
    }).webauthnProxy.runtime,
    "opt-in-required",
  );
  assert.equal(
    detectRemoteSigninCapabilities({
      executorCount: 1,
      webAuthnProxySupported: true,
      webAuthnProxyEnabled: true,
      localClients: 0,
    }).webauthnProxy.runtime,
    "no-local-client",
  );
  assert.equal(
    detectRemoteSigninCapabilities({
      executorCount: 1,
      webAuthnProxySupported: true,
      webAuthnProxyEnabled: true,
      localClients: 1,
    }).webauthnProxy.runtime,
    "ready",
  );
});

test("relay reports executor status for capability detection", () => {
  const relay = new WebAuthnProxyRelay({ generateId: ids() });
  const extension = socket();
  relay.handleExecutorFrame(extension, {
    kind: "browser.webauthn.status",
    enabled: false,
    attached: false,
    supported: true,
  });
  assert.deepEqual(relay.executorEnvironment([extension]), {
    executorCount: 1,
    webAuthnProxySupported: true,
    webAuthnProxyEnabled: false,
  });
  relay.handleExecutorFrame(extension, {
    kind: "browser.webauthn.status",
    enabled: true,
    attached: true,
    supported: true,
  });
  assert.equal(relay.executorEnvironment([extension]).webAuthnProxyEnabled, true);
});

test("core.signin-capabilities route replies with the matrix and live runtime", () => {
  const core = socket();
  const client = socket();
  webAuthnRelay.close();
  webAuthnRelay.registerClient(client);
  try {
    const browser = { executorSockets: () => [] };
    assert.equal(
      handleCoreSigninCapabilities(
        core,
        {
          kind: "core.signin-capabilities",
          requestId: extRequestId3,
        },
        browser,
      ),
      true,
    );
    const result = core.sent[0];
    assert.equal(result.kind, "core.signin-capabilities.result");
    assert.equal(result.requestId, extRequestId3);
    assert.equal(result.ok, true);
    assert.equal(result.capabilities.screencast.extensionPopup, "limited");
    assert.equal(result.capabilities.webauthnProxy.runtime, "no-browser");
    assert.equal(
      handleCoreSigninCapabilities(core, { kind: "core.signin-capabilities" }, browser),
      false,
    );
  } finally {
    webAuthnRelay.close();
  }
});
