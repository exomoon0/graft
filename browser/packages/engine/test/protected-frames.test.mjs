// Protected-frame CDP redaction (Tier 1 #6): classification of restricted child frames
// and the forward|suppress|retract|restore behaviours, plus the agent-visible event
// fan-out wiring (publishBrowserEvent). No Chrome: synthetic CDP events only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Minimal fake chrome.debugger so the events module's install runs without a browser.
const listeners = new Map();
function addListener(path, fn) {
  const list = listeners.get(path) ?? [];
  list.push(fn);
  listeners.set(path, list);
}
function chromeNode(path) {
  return new Proxy(function chromeFn() {}, {
    get(_target, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      if (prop === "addListener") return (fn) => addListener(path, fn);
      if (prop === "removeListener") return (fn) => addListener(path, (listener) => listener);
      if (prop === "hasListener") return (fn) => (listeners.get(path) ?? []).includes(fn);
      return chromeNode(path ? `${path}.${prop}` : prop);
    },
    apply() {
      return Promise.resolve({});
    },
  });
}
globalThis.chrome = chromeNode("");

const { classifyFrame, ProtectedFrameRedactor, setProtectedFrameMode } =
  await import("../dist/cdp/protected-frames.js");
const events = await import("../dist/native-browser-events.js");
const { installEngineListeners } = await import("../dist/native-engine-install.js");
installEngineListeners();

const nav = (id, url, parentId) => ({
  method: "Page.frameNavigated",
  params: { frame: { id, url, ...(parentId ? { parentId } : {}) } },
});
const MAIN = nav("main", "https://shop.example.test/cart");

test("classification: extension and browser-internal frames are always protected", () => {
  assert.deepEqual(classifyFrame({ url: "chrome-extension://abc/popup.html" }), {
    protected: true,
    kind: "extension",
    reason: "extension frame",
  });
  assert.equal(classifyFrame({ url: "chrome://settings" }).kind, "browser-internal");
  assert.equal(classifyFrame({ url: "about:blank" }).protected, false);
  assert.equal(classifyFrame({ url: "https://example.test/", isChild: true }).protected, false);
});

test("classification: host heuristics protect child frames only, never the main frame", () => {
  const stripe = "https://js.stripe.com/v3/elements-inner.html";
  assert.equal(classifyFrame({ url: stripe, isChild: true }).kind, "payment");
  assert.equal(classifyFrame({ url: stripe, isChild: false }).protected, false);
  assert.equal(
    classifyFrame({ url: "https://accounts.google.com/o/oauth2/v2/auth", isChild: true }).kind,
    "oauth",
  );
  assert.equal(
    classifyFrame({ url: "https://login.example.test/enter", isChild: true }).kind,
    "oauth",
  );
  assert.equal(
    classifyFrame({ url: "https://vault.bitwarden.com/", isChild: true }).kind,
    "password-manager",
  );
  // A same-site path that merely mentions oauth in prose is not a frame URL a child loads.
  assert.equal(
    classifyFrame({ url: "https://example.test/oauth-guide", isChild: true }).protected,
    false,
  );
});

test("forward passes protected events unchanged; suppress drops them silently", () => {
  const fwd = new ProtectedFrameRedactor("forward");
  fwd.handle(MAIN);
  assert.equal(fwd.handle(nav("pay", "https://js.stripe.com/v3/", "main")).length, 1);

  const sup = new ProtectedFrameRedactor("suppress");
  sup.handle(MAIN);
  assert.deepEqual(sup.handle(nav("pay", "https://js.stripe.com/v3/", "main")), []);
  assert.deepEqual(
    sup.handle({ method: "Runtime.consoleAPICalled", params: { frameId: "pay" } }),
    [],
  );
  assert.equal(sup.isProtected("pay"), true);
  // Unattributed and main-frame events still pass.
  assert.equal(sup.handle({ method: "Network.responseReceived", params: {} }).length, 1);
  assert.equal(sup.handle(nav("main", "https://shop.example.test/checkout")).length, 1);
});

test("retract emits one synthetic Page.frameDetached on entering a protected URL", () => {
  const redactor = new ProtectedFrameRedactor("retract");
  redactor.handle(MAIN);
  assert.equal(redactor.handle(nav("auth", "https://example.test/login", "main")).length, 1);
  const entered = redactor.handle(nav("auth", "https://accounts.google.com/o/oauth2", "main"));
  assert.deepEqual(entered, [
    {
      method: "Page.frameDetached",
      params: { frameId: "auth", reason: "protected-frame", kind: "oauth" },
    },
  ]);
  // Still protected: no second synthetic, and the real detach is not doubled.
  assert.deepEqual(redactor.handle(nav("auth", "https://accounts.google.com/again", "main")), []);
  assert.deepEqual(
    redactor.handle({ method: "Page.frameDetached", params: { frameId: "auth" } }),
    [],
  );
});

test("restore re-announces the frame when it navigates back out of a protected URL", () => {
  const redactor = new ProtectedFrameRedactor("restore");
  redactor.handle(MAIN);
  redactor.handle(nav("auth", "https://example.test/widget", "main"));
  const entered = redactor.handle(nav("auth", "https://login.example.test/enter", "main"));
  assert.equal(entered[0].method, "Page.frameDetached");
  const exited = redactor.handle(nav("auth", "https://example.test/done", "main"));
  assert.deepEqual(exited, [nav("auth", "https://example.test/done", "main")]);
  assert.equal(redactor.isProtected("auth"), false);
});

test("escape attempt: a protected frame cannot stay visible by renaming its URL host", () => {
  const redactor = new ProtectedFrameRedactor("suppress");
  redactor.handle(MAIN);
  // Subdomain lookalikes of a payment host are classified child-only but still payment.
  assert.deepEqual(redactor.handle(nav("pay", "https://checkout.stripe.com/pay", "main")), []);
  assert.equal(redactor.isProtected("pay"), true);
  // A child that arrives before any main navigation is still a child via its parentId.
  const early = new ProtectedFrameRedactor("suppress");
  assert.deepEqual(early.handle(nav("ext", "chrome-extension://x/menu.html", "main")), []);
  assert.equal(early.isProtected("ext"), true);
});

function target(tabId) {
  return {
    clientInstanceId: "00000000-0000-4000-8000-000000000001",
    browserRunId: "00000000-0000-4000-8000-000000000002",
    tabId,
    tabIncarnation: "00000000-0000-4000-8000-000000000003",
  };
}
function request(step) {
  return {
    kind: "browser.operation",
    requestId: randomUUID(),
    operationId: "op",
    toolCallId: "tool",
    chatId: "chat",
    step,
  };
}

test("the agent-visible fan-out suppresses protected frames and passes the main frame", async () => {
  setProtectedFrameMode("suppress");
  const tabId = 9_100_001;
  const subscribed = await events.executeBrowserEvent(
    request({
      op: "event",
      action: "subscribe",
      event: "Page.frameNavigated",
      target: target(tabId),
    }),
    { tabId },
  );
  events.publishBrowserEvent(tabId, "Page.frameNavigated", {
    frame: { id: "main", url: "https://shop.example.test/cart" },
  });
  events.publishBrowserEvent(tabId, "Page.frameNavigated", {
    frame: { id: "pay", url: "https://js.stripe.com/v3/", parentId: "main" },
  });
  const drained = await events.executeBrowserEvent(
    request({
      op: "event",
      action: "read",
      subscriptionId: subscribed.subscriptionId,
      target: target(tabId),
      timeoutMs: 1,
    }),
    { tabId },
  );
  assert.equal(drained.events.length, 1);
  assert.equal(drained.events[0].params.frame.id, "main");
  await events.executeBrowserEvent(
    request({
      op: "event",
      action: "dispose",
      subscriptionId: subscribed.subscriptionId,
      target: target(tabId),
    }),
    { tabId },
  );
});
