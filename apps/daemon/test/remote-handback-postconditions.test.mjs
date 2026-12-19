// P0.5: type-specific handback postconditions (auth verifies the expected account and tolerates
// legitimate login redirects; destructive actions require observable confirmation) plus
// request-scoped human-lease release. Fake CDP only; no Chrome.
import assert from "node:assert/strict";
import test from "node:test";
import { checkLeasePostcondition } from "../dist/remote-view-lease.js";
import {
  CLIENT,
  fakeChannel,
  fakeViewer,
  makeHub,
  targetKey,
  wait,
} from "./remote-view-helpers.mjs";

function lease(overrides = {}) {
  return {
    targetKey: targetKey(11),
    clientInstanceId: CLIENT,
    tabId: 11,
    title: "Mail",
    url: "https://mail.example/login",
    expectedUrl: "https://mail.example/login",
    expectedOrigin: "https://mail.example",
    acquiredAt: 1,
    sessionId: "s1",
    pausedKeys: [targetKey(11)],
    ...overrides,
  };
}

function documentFor(url = "https://mail.example/inbox") {
  return { tabId: 11, navigationEpoch: "fixture", url };
}

function lastState(viewer) {
  return [...viewer.messages].reverse().find((message) => message.type === "state");
}

async function waitFor(predicate, label, timeout = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("auth handback verifies the expected account and tolerates login redirects", () => {
  const auth = lease({ kind: "auth", expectedAccount: "owner@example.test" });
  assert.equal(
    checkLeasePostcondition(auth, {
      url: "https://mail.example/inbox",
      account: "owner@example.test",
      signedIn: true,
      document: documentFor(),
    }).ok,
    true,
    "same-origin login redirect with the expected account passes",
  );
  assert.equal(
    checkLeasePostcondition(auth, {
      url: "https://accounts.example.test/oauth/complete",
      text: "Signed in as owner@example.test",
    }).ok,
    false,
    "SSO page text cannot prove identity",
  );
  assert.equal(
    checkLeasePostcondition(auth, {
      url: "https://mail.example/inbox",
      account: "other@example.test",
    }).ok,
    false,
    "wrong account fails closed",
  );
  assert.equal(
    checkLeasePostcondition(auth, { url: "https://mail.example/inbox" }).ok,
    false,
    "missing observed account fails closed",
  );
  const noAccount = lease({ kind: "auth" });
  assert.equal(
    checkLeasePostcondition(noAccount, { url: "https://mail.example/inbox" }).ok,
    false,
    "a same-origin path change does not prove an active account",
  );
  assert.equal(
    checkLeasePostcondition(noAccount, { url: "https://evil.example/phish" }).ok,
    false,
    "a different origin still fails closed",
  );
});

test("destructive handback requires observable confirmation; plain handoff keeps page check", () => {
  const cliff = lease({
    kind: "cliff-edge",
    confirmation: "Order confirmed",
    actionLabel: "Place order",
  });
  assert.equal(
    checkLeasePostcondition(cliff, {
      url: cliff.url,
      text: "Not submitted",
    }).ok,
    false,
  );
  assert.equal(
    checkLeasePostcondition(cliff, {
      url: "https://mail.example/orders/42",
      text: "Review order",
    }).ok,
    false,
    "no observable confirmation fails closed",
  );
  assert.equal(
    checkLeasePostcondition(cliff, {
      url: "https://mail.example/orders/42",
      confirmation: "Order confirmed",
    }).ok,
    true,
    "an explicit observed confirmation signal passes",
  );
  const plain = lease();
  assert.equal(checkLeasePostcondition(plain, { url: "https://mail.example/login" }).ok, true);
  assert.equal(checkLeasePostcondition(plain, { url: "https://mail.example/other" }).ok, false);
});

test("hub carries auth expectations into the lease and verifies them on handback", async () => {
  let observedAccount = "owner@example.test";
  const completed = [];
  const { hub, gate, tabs } = makeHub({
    onAuthHandback: (event) => completed.push(event),
    observe: async () => ({
      url: "https://mail.example/inbox",
      account: observedAccount,
      signedIn: true,
      document: documentFor(),
    }),
  });
  const record = {
    requestId: "w0123456789abcdef0123",
    kind: "auth",
    tabId: 11,
    profile: CLIENT,
    expectedUrl: "https://mail.example/inbox",
    expectedOrigin: "https://mail.example",
    expectedAccount: "owner@example.test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  tabs[0].url = "https://mail.example/inbox";
  const created = await hub.openRequestSession(record);
  const viewer = fakeViewer();
  await hub.attachViewer(created.sessionId, created.token, viewer);
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "takeover",
      seq: 1,
      epoch: hub.epoch,
      targetGen: created.targetGen,
      viewportGen: created.viewportGen,
    }),
  );
  for (let i = 0; i < 100 && hub.listLeases().length < 1; i++) await wait(5);
  for (let i = 0; i < 100 && hub.stateForSession(created.sessionId)?.draining; i++) await wait(5);
  const held = hub.listLeases()[0];
  assert.equal(held.kind, "auth");
  assert.equal(held.expectedAccount, "owner@example.test");
  assert.equal(held.requestId, record.requestId);

  observedAccount = "other@example.test";
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "handback",
      seq: 2,
      epoch: hub.epoch,
      targetGen: created.targetGen + 1,
      viewportGen: created.viewportGen,
    }),
  );
  await waitFor(
    () => viewer.messages.some((item) => item.message === "handback recheck failed"),
    "wrong-account refusal",
  );
  assert.equal(gate.isPaused(targetKey(11)), true, "lease stays held after wrong account");
  assert.deepEqual(completed, [], "wrong-account handback publishes no completion");

  observedAccount = "owner@example.test";
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "handback",
      seq: 3,
      epoch: hub.epoch,
      targetGen: created.targetGen + 1,
      viewportGen: created.viewportGen,
    }),
  );
  await waitFor(() => lastState(viewer)?.mode === "agent", "verified handback");
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.equal(hub.listLeases().length, 0);
});

test("releaseLeaseForRequest returns control for a unified request id after postcondition", async () => {
  const completed = [];
  const { hub, gate, tabs } = makeHub({
    onAuthHandback: (event) => completed.push(event),
    observe: async () => ({
      url: "https://mail.example/inbox",
      account: "owner@example.test",
      signedIn: true,
      document: documentFor(),
    }),
  });
  tabs[0].url = "https://mail.example/inbox";
  const created = await hub.openRequestSession({
    requestId: "w1123456789abcdef0123",
    kind: "auth",
    tabId: 11,
    profile: CLIENT,
    expectedUrl: "https://mail.example/inbox",
    expectedOrigin: "https://mail.example",
    expectedAccount: "owner@example.test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const viewer = fakeViewer();
  await hub.attachViewer(created.sessionId, created.token, viewer);
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "takeover",
      seq: 1,
      epoch: hub.epoch,
      targetGen: created.targetGen,
      viewportGen: created.viewportGen,
    }),
  );
  for (let i = 0; i < 100 && hub.listLeases().length < 1; i++) await wait(5);
  for (let i = 0; i < 100 && hub.stateForSession(created.sessionId)?.draining; i++) await wait(5);
  assert.equal(gate.isPaused(targetKey(11)), true);
  const missing = await hub.releaseLeaseForRequest("w99999999999999999999");
  assert.equal(missing.released, false);
  assert.deepEqual(completed, []);
  const released = await hub.releaseLeaseForRequest("w1123456789abcdef0123");
  assert.equal(released.released, true);
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.equal(hub.listLeases().length, 0);
  assert.deepEqual(
    completed,
    [
      {
        requestId: "w1123456789abcdef0123",
        browser: CLIENT,
        hostname: "mail.example",
      },
    ],
    "only verified handback emits a minimal event",
  );
  await hub.releaseLeaseForRequest("w1123456789abcdef0123");
  assert.equal(completed.length, 1);
});

test("generic success text and a changed URL do not reconcile a cliff-edge write", () => {
  const cliff = lease({ kind: "cliff-edge" });
  assert.equal(checkLeasePostcondition(cliff, { url: cliff.url, text: "Not submitted" }).ok, false);
  assert.equal(
    checkLeasePostcondition(cliff, { url: "https://mail.example/done", confirmation: true }).ok,
    false,
  );
});

test("an active account on a different tab cannot hand control back", () => {
  const auth = lease({ kind: "auth", expectedAccount: "@bob" });
  const url = "https://mail.example/inbox";
  const facts = {
    url,
    signedIn: true,
    account: "@bob",
    document: { ...documentFor(url), tabId: 12 },
  };
  assert.equal(checkLeasePostcondition(auth, facts).ok, false);
});

test("F4/J31: unsupported non-X account observation is explicit and only a trusted human confirmation reconciles it", async () => {
  const { observeExactDocument } = await import("../dist/site-account-observer.js");
  const url = "https://mail.example/inbox";
  const command = async (method) =>
    method === "Runtime.evaluate"
      ? { result: { value: { url, hasLoginForm: false, account: null } } }
      : { frameTree: { frame: { id: "main", loaderId: "1", url } } };
  const facts = await observeExactDocument(11, command);
  assert.equal(facts.signedIn, "unknown");
  assert.equal(facts.accountSupport, "unsupported");
  assert.equal(facts.account, undefined);
  const auth = lease({
    kind: "auth",
    requestId: "w2123456789abcdef0123",
    expectedAccount: "owner@example.test",
    expectedOrigin: "https://mail.example",
  });
  const unsupported = {
    url,
    signedIn: "unknown",
    document: { tabId: 11, navigationEpoch: "1", url },
  };
  assert.equal(
    checkLeasePostcondition(auth, { ...unsupported, text: "Signed in as owner@example.test" }).ok,
    false,
    "page text never reconciles an auth handback",
  );
  assert.equal(checkLeasePostcondition(auth, unsupported).ok, false);
  assert.equal(
    checkLeasePostcondition(auth, { ...unsupported, reconciled: "human-confirmed" }).ok,
    true,
    "the daemon's trusted human confirmation reconciles a supported-or-unsupported site",
  );
  assert.equal(
    checkLeasePostcondition(lease({ kind: "auth", expectedAccount: "owner@example.test" }), {
      ...unsupported,
      reconciled: "human-confirmed",
    }).ok,
    false,
    "a lease with no HumanRequest id cannot be reconciled",
  );
  assert.equal(
    checkLeasePostcondition(auth, {
      ...unsupported,
      url: "https://mail.example/login",
      document: { tabId: 11, navigationEpoch: "2", url: "https://mail.example/login" },
      reconciled: "human-confirmed",
    }).ok,
    false,
    "a sign-in document is never reconciled",
  );
});

test("F4/J31: releaseLeaseForRequest reconciles a held auth lease only when the human confirmation is passed", async () => {
  const completed = [];
  const cdp = fakeChannel();
  const url = "https://mail.example/inbox";
  cdp.handlers.set("Page.getFrameTree", () => ({
    frameTree: { frame: { id: "main", loaderId: "1", url } },
  }));
  cdp.handlers.set("Runtime.evaluate", () => ({
    result: { value: { url, hasLoginForm: false, account: null } },
  }));
  const { hub, gate, tabs } = makeHub({
    cdp,
    onAuthHandback: (event) => completed.push(event),
    observe: async () => ({
      url,
      signedIn: "unknown",
      document: documentFor(url),
    }),
  });
  tabs[0].url = "https://mail.example/inbox";
  const requestId = "w3123456789abcdef0123";
  const created = await hub.openRequestSession({
    requestId,
    kind: "auth",
    tabId: 11,
    profile: CLIENT,
    expectedUrl: "https://mail.example/inbox",
    expectedOrigin: "https://mail.example",
    expectedAccount: "owner@example.test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const viewer = fakeViewer();
  await hub.attachViewer(created.sessionId, created.token, viewer);
  hub.handleViewerMessage(
    created.sessionId,
    JSON.stringify({
      type: "takeover",
      seq: 1,
      epoch: hub.epoch,
      targetGen: created.targetGen,
      viewportGen: created.viewportGen,
    }),
  );
  for (let i = 0; i < 100 && hub.listLeases().length < 1; i++) await wait(5);
  for (let i = 0; i < 100 && hub.stateForSession(created.sessionId)?.draining; i++) await wait(5);
  assert.equal(gate.isPaused(targetKey(11)), true);
  hub.lockSession(created.sessionId, "closed");
  assert.equal(hub.listSessions().length, 0);
  const unconfirmed = await hub.releaseLeaseForRequest(requestId);
  assert.equal(
    unconfirmed.released,
    false,
    "without the trusted confirmation the lease stays held",
  );
  assert.equal(gate.isPaused(targetKey(11)), true);
  const released = await hub.releaseLeaseForRequest(requestId, { reconciled: "human-confirmed" });
  assert.equal(released.released, true);
  assert.equal(gate.isPaused(targetKey(11)), false);
  assert.equal(completed.length, 1);
});
