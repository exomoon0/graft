import assert from "node:assert/strict";
import test from "node:test";
import {
  TEACH_CAPTURE_MAX_DURATION_MS,
  WriteReplayRefusedError,
  assertReadReplayAllowed,
  canReplayDemonstrated,
  captureForget,
  startTeachCapture,
} from "../dist/teach-capture.js";

function makeFakeClock(start = 1_700_000_000_000) {
  let time = start;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => time,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: time + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      time += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= time) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingTimers: () => timers.size,
  };
}

test("visible session enforces single tab, single origin, and ignores unrelated tabs", () => {
  const clock = makeFakeClock();
  const session = startTeachCapture({
    tabId: 42,
    origin: "https://shop.example/products",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const status = session.status();
  assert.equal(status.visible, true);
  assert.equal(status.active, true);
  assert.equal(status.tabId, 42);
  assert.equal(status.origin, "https://shop.example");
  assert.equal(status.remainingMs, TEACH_CAPTURE_MAX_DURATION_MS);

  // Unrelated tab gesture, extraInfo, and exchange are ignored without pausing.
  const gOther = session.recordGesture({
    tabId: 99,
    kind: "click",
    url: "https://other.example/login",
    field: { inputType: "password" },
  });
  assert.deepEqual(gOther, { accepted: false, reason: "unrelated_tab" });
  const xOther = session.recordExchange({
    tabId: 99,
    requestId: "r-other",
    method: "GET",
    url: "https://shop.example/api/items",
    status: 200,
  });
  assert.deepEqual(xOther, { accepted: false, reason: "unrelated_tab" });
  const eOther = session.recordExtraInfo({
    tabId: 99,
    requestId: "r-other",
    phase: "request",
    headers: { cookie: "sid=other" },
  });
  assert.deepEqual(eOther, { accepted: false, reason: "unrelated_tab" });

  assert.equal(session.status().active, true);
  assert.equal(session.status().ignoredOtherTabs, 3);
  assert.equal(session.status().hasCookies, false);

  // Off-origin exchange on the scoped tab is ignored.
  const offOrigin = session.recordExchange({
    tabId: 42,
    requestId: "r-off",
    method: "GET",
    url: "https://analytics.thirdparty.example/collect",
    status: 200,
  });
  assert.deepEqual(offOrigin, { accepted: false, reason: "off_origin_ignored" });
  assert.equal(session.status().exchangeCount, 0);
});

test("caps duration at 5 min, expires automatically, and cleans up on stop/disconnect", () => {
  const clock = makeFakeClock();
  const cleanups = [];
  const session = startTeachCapture({
    tabId: 7,
    origin: "https://shop.example",
    durationMs: 60 * 60 * 1000, // clamped to 5 min
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onCleanup: (reason) => cleanups.push(reason),
  });

  assert.equal(session.maxDurationMs, TEACH_CAPTURE_MAX_DURATION_MS);
  assert.equal(clock.pendingTimers(), 1);

  clock.advance(TEACH_CAPTURE_MAX_DURATION_MS);
  assert.equal(session.status().status, "expired");
  assert.equal(session.status().active, false);
  assert.equal(session.status().remainingMs, 0);
  assert.deepEqual(cleanups, ["expired"]);

  const afterExpiry = session.recordGesture({ kind: "click", tabId: 7 });
  assert.deepEqual(afterExpiry, { accepted: false, reason: "expired" });

  // Disconnect cleans up immediately before the 5-min timer fires.
  const dcCleanups = [];
  const s2 = startTeachCapture({
    tabId: 8,
    origin: "https://shop.example",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onCleanup: (reason) => dcCleanups.push(reason),
  });
  assert.equal(clock.pendingTimers(), 1);
  const dcStatus = s2.disconnect();
  assert.equal(dcStatus.status, "expired");
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(dcCleanups, ["disconnect"]);

  // Early stop preserves data for review but cancels timer.
  const stopCleanups = [];
  const s3 = startTeachCapture({
    tabId: 9,
    origin: "https://shop.example",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onCleanup: (reason) => stopCleanups.push(reason),
  });
  s3.recordGesture({ tabId: 9, kind: "click", landmark: { testId: "search-btn" } });
  const stopped = s3.stop();
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.gestureCount, 1);
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(stopCleanups, ["stopped"]);
});

test("pauses at password, MFA, payment details, and unexpected origins", () => {
  const clock = makeFakeClock();
  const cases = [
    {
      name: "password field",
      gesture: { tabId: 1, kind: "fill", field: { inputType: "password" }, value: "s3cr3t!" },
      reason: "password",
    },
    {
      name: "MFA field",
      gesture: {
        tabId: 1,
        kind: "fill",
        field: { name: "otp", autocomplete: "one-time-code" },
        value: "123456",
      },
      reason: "mfa",
    },
    {
      name: "payment field",
      gesture: {
        tabId: 1,
        kind: "fill",
        field: { name: "cardNumber", autocomplete: "cc-number" },
        value: "4242424242424242",
      },
      reason: "payment",
    },
    {
      name: "unexpected origin",
      gesture: { tabId: 1, kind: "navigate", url: "https://evil.example/phish" },
      reason: "unexpected_origin",
    },
  ];

  for (const tc of cases) {
    const session = startTeachCapture({
      tabId: 1,
      origin: "https://shop.example",
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const res = session.recordGesture(tc.gesture);
    assert.equal(res.accepted, false, tc.name);
    assert.equal(res.paused, true, tc.name);
    assert.equal(res.pauseReason, tc.reason, tc.name);
    assert.equal(session.status().paused, true, tc.name);

    // Events while paused are dropped.
    const dropped = session.recordGesture({ tabId: 1, kind: "click" });
    assert.equal(dropped.accepted, false, tc.name);
    assert.equal(session.status().droppedWhilePaused, 1, tc.name);

    // Export never contains the sensitive value.
    const exp = session.exportSanitized({ reviewed: true });
    assert.equal(exp.ok, true, tc.name);
    if (tc.gesture.value) {
      assert.ok(!JSON.stringify(exp).includes(tc.gesture.value), tc.name);
    }

    // Resume on unexpected origin fails closed.
    if (tc.reason === "unexpected_origin") {
      assert.deepEqual(session.resume("https://evil.example/phish"), {
        resumed: false,
        reason: "unexpected_origin",
      });
    }
    assert.deepEqual(session.resume("https://shop.example/"), { resumed: true });
    assert.equal(session.status().active, true, tc.name);
  }
});

test("masks secrets with secret:<n>, handles Network.*ExtraInfo, and supports capture_forget", () => {
  const clock = makeFakeClock();
  const rawToken = "sk_live_ABCDEF1234567890";
  const rawCookie = "session_id=topsecret999";
  const session = startTeachCapture({
    tabId: 5,
    origin: "https://shop.example",
    passiveSuggest: true,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const g = session.recordGesture({
    tabId: 5,
    kind: "fill",
    field: { name: "apiToken" },
    value: rawToken,
    secret: true,
    landmark: { testId: "token-input" },
  });
  assert.equal(g.accepted, true);

  session.recordExtraInfo({
    tabId: 5,
    requestId: "req-1",
    phase: "request",
    headers: { Cookie: rawCookie, Authorization: `Bearer ${rawToken}` },
  });
  session.recordExchange({
    tabId: 5,
    requestId: "req-1",
    method: "GET",
    url: `https://shop.example/api/data?token=${rawToken}&q=coffee`,
    status: 200,
    responseHeaders: { "content-type": "application/json" },
    json: { ok: true, echo: rawToken },
  });

  const preview = session.exportSanitized();
  assert.equal(preview.ok, true);
  assert.equal(preview.reviewed, false);
  assert.equal(preview.exportReady, false);
  assert.equal(preview.provenance, "auto");
  assert.ok(preview.secretPlaceholders.includes("secret:1"));
  assert.ok(preview.redactedCount >= 2);
  const serialized = JSON.stringify(preview);
  assert.ok(!serialized.includes(rawToken));
  assert.ok(!serialized.includes(rawCookie));

  // Anonymous passive suggester drops sessions with cookies/secret headers.
  assert.equal(preview.anonymousSuggestions.length, 0);
  assert.equal(preview.anonymousDroppedReason, "session_has_cookies");

  // Forget a single secret placeholder.
  const forgetOne = captureForget(session, { scope: "secret", id: "secret:1" });
  assert.equal(forgetOne.forgotten, true);
  assert.equal(forgetOne.scope, "secret");
  assert.ok(forgetOne.removedCount >= 1);

  // Revoke wipes everything and blocks export.
  session.revoke();
  assert.equal(session.status().status, "revoked");
  const afterRevoke = session.exportSanitized({ reviewed: true });
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.reason, "revoked");

  // Full session forget wipes and marks deleted.
  const forgetAll = captureForget(session, { scope: "session" });
  assert.equal(forgetAll.forgotten, true);
  assert.equal(session.status().status, "deleted");
});

test("binds gestures to landmarks and verifies changed input before reusable", () => {
  const clock = makeFakeClock();
  const session = startTeachCapture({
    tabId: 12,
    origin: "https://shop.example",
    passiveSuggest: true,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  session.recordGesture({
    tabId: 12,
    kind: "fill",
    timestamp: clock.now(),
    landmark: { testId: "search-input", role: "textbox", name: "Search" },
    field: { name: "q" },
    value: "coffee",
  });
  clock.advance(200);
  session.recordGesture({
    tabId: 12,
    kind: "click",
    timestamp: clock.now(),
    landmark: { testId: "search-submit", role: "button", name: "Search" },
  });
  clock.advance(150);
  session.recordExchange({
    tabId: 12,
    requestId: "req-search",
    method: "GET",
    url: "https://shop.example/api/search?q=coffee",
    status: 200,
    timestamp: clock.now(),
    responseHeaders: { "content-type": "application/json" },
    json: { query: "coffee", results: [{ id: 1, name: "Roast" }] },
  });

  const reviewed = session.exportSanitized({ reviewed: true });
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.reviewed, true);
  assert.equal(reviewed.exportReady, true);
  assert.equal(reviewed.readCandidates.length, 1);
  assert.equal(reviewed.anonymousSuggestions.length, 1);
  assert.equal(reviewed.anonymousSuggestions[0].provenance, "auto");

  const readBinding = reviewed.readCandidates[0];
  assert.equal(readBinding.provenance, "auto");
  assert.equal(readBinding.landmark.signature, "testid:search-submit");
  assert.equal(readBinding.candidateParameters.length, 1);
  assert.equal(readBinding.candidateParameters[0].name, "q");
  assert.equal(readBinding.reusable, false);
  assert.equal(readBinding.replayAllowed, true);

  // Changed-input verification rejects unchanged input and unchanged output.
  assert.deepEqual(
    session.verifyRead(readBinding.id, {
      inputValue: "coffee",
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      json: { query: "tea", results: [{ id: 2, name: "Green Tea" }] },
    }),
    { reusable: false, verified: false, reason: "input_unchanged" },
  );
  assert.deepEqual(
    session.verifyRead(readBinding.id, {
      inputValue: "tea",
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      json: { query: "coffee", results: [{ id: 1, name: "Roast" }] },
    }),
    { reusable: false, verified: false, reason: "output_unchanged" },
  );
  assert.deepEqual(
    session.verifyRead(readBinding.id, {
      inputValue: "tea",
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      json: { query: "tea", results: [{ id: 2, name: "Green Tea" }] },
    }),
    { reusable: true, verified: true, reason: "verified_changed_input" },
  );
});

test("refuses implicit replay and verification of demonstrated writes", () => {
  const clock = makeFakeClock();
  const session = startTeachCapture({
    tabId: 12,
    origin: "https://shop.example",
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  session.recordGesture({
    tabId: 12,
    kind: "click",
    timestamp: clock.now(),
    landmark: { testId: "add-to-cart", role: "button", name: "Add to cart" },
  });
  clock.advance(100);
  session.recordExchange({
    tabId: 12,
    requestId: "req-write",
    method: "POST",
    url: "https://shop.example/api/cart",
    status: 201,
    timestamp: clock.now(),
    responseHeaders: { "content-type": "application/json" },
    json: { added: true },
  });

  const reviewed = session.exportSanitized({ reviewed: true });
  assert.equal(reviewed.demonstratedWrites.length, 1);

  const writeBinding = reviewed.demonstratedWrites[0];
  assert.equal(writeBinding.isWrite, true);
  assert.equal(writeBinding.replayAllowed, false);
  assert.equal(writeBinding.requiresExplicitApproval, true);
  assert.deepEqual(
    session.verifyRead(writeBinding.id, {
      inputValue: "other",
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      json: { added: true },
    }),
    { reusable: false, verified: false, reason: "write_replay_refused" },
  );
  assert.equal(canReplayDemonstrated(writeBinding).allowed, false);
  assert.equal(canReplayDemonstrated(writeBinding).code, "write_replay_refused");
  assert.throws(() => assertReadReplayAllowed(writeBinding), WriteReplayRefusedError);
  assert.throws(
    () => assertReadReplayAllowed({ method: "GET", path: "/api/order/delete" }),
    WriteReplayRefusedError,
  );
});
