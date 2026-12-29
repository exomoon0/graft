// Focused hand-off tests: adaptive crop clamping, exact coordinate mapping across crop/pan/zoom,
// separate input scoping vs visual expand, 5-min default TTL, kill switch /revoke, explicit Done
// outcome (never implies approval), and opt-in local webhook/command notification hook.
import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import {
  computeFocusCrop,
  isPointInScope,
  mapCropFractionToCss,
  validateFocusSpec,
} from "../dist/handoff-focus.js";
import { createHandoffHookDispatcher } from "../dist/handoff-hook.js";
import { mapViewerInput } from "../dist/tab-handoff-input.js";
import { HANDOFF_DEFAULT_TTL_MS, TabHandoffHub, tabHandoffCall } from "../dist/tab-handoff.js";

function fakeChannel() {
  const handlers = new Set();
  const fired = [];
  return {
    fired,
    bind() {},
    release() {},
    connected() {
      return true;
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    fire(_target, method, params) {
      fired.push({ method, params });
    },
    async command(_target, method) {
      if (method === "Page.getLayoutMetrics")
        return { layoutViewport: { clientWidth: 1280, clientHeight: 720 } };
      if (method === "Runtime.evaluate")
        return {
          result: {
            value: {
              rect: { x: 400, y: 200, width: 300, height: 180 },
              numeric: true,
            },
          },
        };
      return {};
    },
  };
}

const resolver = async (tabId) => ({
  target: {
    clientInstanceId: "browser-1",
    browserRunId: "run-1",
    tabId,
    tabIncarnation: "inc-1",
  },
  chatId: "chat-1",
  title: "2FA Verification",
  url: "https://example.com/verify",
});

test("default TTL is 5 minutes (300s)", () => {
  assert.equal(HANDOFF_DEFAULT_TTL_MS, 5 * 60_000);
});

test("computeFocusCrop expands with padding and clamps to viewport bounds", () => {
  const crop = computeFocusCrop(
    { x: 10, y: 15, width: 120, height: 80 },
    { width: 1280, height: 720 },
    24,
  );
  assert.deepEqual(crop, { x: 0, y: 0, width: 154, height: 119 });

  const bottomRight = computeFocusCrop(
    { x: 1200, y: 690, width: 100, height: 60 },
    { width: 1280, height: 720 },
    30,
  );
  assert.equal(bottomRight.x + bottomRight.width <= 1280, true);
  assert.equal(bottomRight.y + bottomRight.height <= 720, true);

  const tiny = computeFocusCrop(
    { x: 500, y: 300, width: 4, height: 4 },
    { width: 1280, height: 720 },
    0,
  );
  assert.equal(tiny.width >= 48, true);
  assert.equal(tiny.height >= 48, true);
});

test("mapCropFractionToCss maps exactly across crop, expand, pan, and zoom", () => {
  const viewport = { width: 1280, height: 720 };
  const crop = { x: 400, y: 200, width: 400, height: 200 };

  assert.deepEqual(mapCropFractionToCss(0, 0, viewport, crop), { x: 400, y: 200 });
  assert.deepEqual(mapCropFractionToCss(0.5, 0.5, viewport, crop), { x: 600, y: 300 });
  assert.deepEqual(mapCropFractionToCss(1, 1, viewport, crop), { x: 800, y: 400 });

  // Expanded view maps full page.
  assert.deepEqual(mapCropFractionToCss(0.5, 0.5, viewport, crop, { expanded: true }), {
    x: 640,
    y: 360,
  });

  // Zoom 2x centered (panX=0.5, panY=0.5) shows [500..700, 250..350].
  assert.deepEqual(mapCropFractionToCss(0, 0, viewport, crop, { zoom: 2, panX: 0.5, panY: 0.5 }), {
    x: 500,
    y: 250,
  });
  assert.deepEqual(mapCropFractionToCss(1, 1, viewport, crop, { zoom: 2, panX: 0.5, panY: 0.5 }), {
    x: 700,
    y: 350,
  });

  // Pan to top-left corner at 2x zoom shows [400..600, 200..300].
  assert.deepEqual(mapCropFractionToCss(0, 0, viewport, crop, { zoom: 2, panX: 0, panY: 0 }), {
    x: 400,
    y: 200,
  });
  assert.deepEqual(mapCropFractionToCss(1, 1, viewport, crop, { zoom: 2, panX: 0, panY: 0 }), {
    x: 600,
    y: 300,
  });
});

test("input scoping is enforced separately from visual expand toggle", () => {
  const viewport = { width: 1280, height: 720 };
  const crop = { x: 400, y: 200, width: 300, height: 200 };

  assert.equal(isPointInScope(450, 250, crop), true);
  assert.equal(isPointInScope(100, 100, crop), false);

  // Inside crop works.
  const inside = mapViewerInput(
    { type: "mouse", action: "down", fx: 0.5, fy: 0.5, view: { expanded: false } },
    viewport,
    { crop, inputScope: "crop" },
  );
  assert.equal(inside[0].params.x, 550);
  assert.equal(inside[0].params.y, 300);

  // Visually expanded to full page STILL blocks pointer input outside the scoped crop.
  assert.throws(
    () =>
      mapViewerInput(
        { type: "mouse", action: "down", fx: 0.05, fy: 0.05, view: { expanded: true } },
        viewport,
        { crop, inputScope: "crop" },
      ),
    /HANDOFF_INPUT_OUT_OF_SCOPE/,
  );

  // Explicit page scope allows clicks outside the crop when expanded.
  const allowed = mapViewerInput(
    { type: "mouse", action: "down", fx: 0.05, fy: 0.05, view: { expanded: true } },
    viewport,
    { crop, inputScope: "page" },
  );
  assert.equal(allowed[0].params.x, 64);
  assert.equal(allowed[0].params.y, 36);
});

test("validateFocusSpec validates fields strictly and rejects unknown keys", () => {
  assert.deepEqual(
    validateFocusSpec({
      selector: "#otp-widget",
      padding: 16,
      inputMode: "numeric",
      inputScope: "crop",
      autoCloseMs: 3000,
      label: "Enter code",
    }),
    {
      selector: "#otp-widget",
      padding: 16,
      inputMode: "numeric",
      inputScope: "crop",
      autoCloseMs: 3000,
      label: "Enter code",
    },
  );
  assert.throws(() => validateFocusSpec({ unknown: true }), /does not accept option unknown/);
  assert.throws(() => validateFocusSpec({ padding: -1 }), /padding/);
  assert.throws(() => validateFocusSpec({ inputScope: "bogus" }), /inputScope/);
  assert.throws(() => validateFocusSpec({ autoCloseMs: 99_999 }), /autoCloseMs/);
});

test("Done button wakes waiter with verificationRequired=true and approved=false", async () => {
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    reconnectGraceMs: 0,
  });
  try {
    const receipt = await tabHandoffCall(
      {
        tabHandoff: "start",
        tabId: 12,
        focus: { selector: "#otp", inputScope: "crop", autoCloseMs: 3000 },
      },
      hub,
    );
    assert.equal(receipt.ttlSeconds, 300);
    assert.equal(receipt.focused, true);
    assert.equal(receipt.inputScope, "crop");
    assert.equal(receipt.verificationRequired, true);
    assert.equal(receipt.approved, false);
    assert.match(receipt.revokePath, /^\/handoff\/[^/]+\/revoke$/);

    const outcomePromise = hub.waitOutcome(receipt.id, 5000);
    const wsUrl = receipt.url.replace(/^http:/, "ws:");
    const ws = new WebSocket(wsUrl);
    const messages = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    await new Promise((resolve) => ws.once("open", resolve));
    // Wait for initial state + focus message.
    await new Promise((resolve) => setTimeout(resolve, 40));

    const focusMsg = messages.find((m) => m.type === "focus");
    assert.ok(focusMsg, "server sends focus message with crop and OTP hint");
    assert.equal(focusMsg.inputMode, "numeric");
    assert.equal(focusMsg.inputScope, "crop");
    assert.equal(focusMsg.autoCloseMs, 3000);
    assert.equal(focusMsg.approved, false);

    ws.send(JSON.stringify({ type: "done" }));
    const outcome = await outcomePromise;
    assert.equal(outcome.reason, "done");
    assert.equal(outcome.verificationRequired, true);
    assert.equal(outcome.approved, false);
    assert.deepEqual(await tabHandoffCall({ tabHandoff: "outcome", id: receipt.id }, hub), outcome);
  } finally {
    await hub.closeAll();
  }
});

test("POST /handoff/<token>/revoke instantly kills the session and never implies approval", async () => {
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    reconnectGraceMs: 0,
  });
  try {
    const receipt = await tabHandoffCall({ tabHandoff: "start", tabId: 15 }, hub);
    const revokeUrl = `${receipt.url}/revoke`;
    const res = await fetch(revokeUrl, { method: "POST" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, "revoked");
    assert.equal(body.verificationRequired, true);
    assert.equal(body.approved, false);
    assert.equal(body.outcome.reason, "revoked");
    assert.deepEqual(hub.list(), []);

    // Second revoke returns 404.
    const second = await fetch(revokeUrl, { method: "POST" });
    assert.equal(second.status, 404);
  } finally {
    await hub.closeAll();
  }
});

test("timeout sweep records verificationRequired=true and approved=false", async () => {
  let now = 1_000_000;
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: resolver,
    now: () => now,
  });
  try {
    const handle = await hub.start({ tabId: 21, ttlSeconds: 10 });
    now += 15_000;
    const ended = hub.sweep();
    assert.deepEqual(ended, [handle.id]);
    const outcome = hub.getOutcome(handle.id);
    assert.equal(outcome.reason, "timeout");
    assert.equal(outcome.verificationRequired, true);
    assert.equal(outcome.approved, false);
  } finally {
    await hub.closeAll();
  }
});

test("handoff hook is off by default and emits redacted payloads when configured", async () => {
  const off = createHandoffHookDispatcher({});
  assert.equal(off.enabled, false);

  const calls = [];
  const posts = [];
  const hook = createHandoffHookDispatcher(
    {
      GRAFT_HANDOFF_HOOK_COMMAND: '["/usr/bin/notify-send","Graft"]',
      GRAFT_HANDOFF_HOOK_URL: "https://hooks.example.com/hook",
    },
    {
      runCommand: (file, args, input) => calls.push({ file, args, payload: JSON.parse(input) }),
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      post: async (pinned, headers, body) => {
        posts.push({ pinned, headers, payload: JSON.parse(body) });
        return { status: 200 };
      },
      now: () => new Date("2026-12-29T00:00:00.000Z"),
    },
  );
  assert.equal(hook.enabled, true);
  hook.emit({ event: "handoff.done", sessionId: "abc12345", reason: "done" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/usr/bin/notify-send");
  assert.deepEqual(calls[0].args, ["Graft"]);
  assert.equal(calls[0].payload.verificationRequired, true);
  assert.equal(calls[0].payload.approved, false);
  assert.equal(calls[0].payload.url, undefined);
  assert.equal(calls[0].payload.token, undefined);

  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers["x-graft-event"], "handoff.done");
  assert.equal(posts[0].payload.sessionId, "abc12345");
  assert.equal(posts[0].payload.approved, false);
});
