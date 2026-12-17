// Remote-view auth, input mapping, adaptive screencast and redaction: scoped bearer tokens,
// short-lived signed session tokens, single-use exchange tickets, sanitized/fenced input,
// bounded latest-frame queue with ACK on every frame, and zero-secret diagnostics. No browser.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hasRemoteViewScope,
  parseBearerHeader,
  redactSecrets,
  RemoteViewBearerAuth,
  RemoteViewSessionTokens,
  RemoteViewTicketStore,
} from "../dist/remote-view-auth.js";
import { resolveRemoteViewConfig } from "../dist/remote-view-config.js";
import {
  parseRemoteViewMessage,
  sanitizeNavigationUrl,
  virtualKeyCode,
} from "../dist/remote-view-input.js";
import { RemoteViewScreencast } from "../dist/remote-view-screencast.js";
import { makeConfig } from "./remote-view-helpers.mjs";

test("auth: scoped bearer tokens, signed session tokens and single-use tickets fail closed", () => {
  assert.equal(parseBearerHeader("Bearer abc"), "abc");
  assert.equal(parseBearerHeader("bearer abc"), "abc");
  assert.equal(parseBearerHeader("Basic abc"), "");
  assert.equal(parseBearerHeader(undefined), "");

  const config = makeConfig();
  const auth = new RemoteViewBearerAuth(config.bearerTokens);
  const primary = auth.authenticate("primary-bearer-secret-0123456789");
  const read = auth.authenticate("readonly-bearer-secret-0123456789");
  assert.ok(primary);
  assert.equal(primary.kind, "bearer");
  assert.equal(hasRemoteViewScope(primary, "view"), true);
  assert.equal(hasRemoteViewScope(primary, "control"), true);
  assert.ok(read);
  assert.equal(hasRemoteViewScope(read, "view"), true);
  assert.equal(hasRemoteViewScope(read, "control"), false);
  assert.equal(auth.authenticate("wrong"), undefined);
  assert.equal(auth.authenticate(""), undefined);
  assert.equal(auth.revoke("primary-bearer-secret-0123456789"), true);
  assert.equal(auth.authenticate("primary-bearer-secret-0123456789"), undefined);
  assert.ok(auth.authenticate("readonly-bearer-secret-0123456789"));
  assert.equal(auth.revoke("not-a-token"), false);

  let now = 500_000;
  const tokens = new RemoteViewSessionTokens(Buffer.alloc(32, 7), () => now);
  const issued = tokens.issue({
    sessionId: "sess-1",
    subject: "primary",
    scopes: ["view", "control"],
    tabs: [11, 12],
    ttlMs: 1_000,
  });
  assert.equal(issued.payload.exp, 501_000);
  assert.deepEqual(tokens.verify(issued.token)?.tabs, [11, 12]);
  assert.equal(tokens.verify(issued.token)?.sid, "sess-1");
  assert.equal(tokens.verify(`${issued.token}x`), undefined, "tampered signature refused");
  assert.equal(tokens.verify("rv1.bad.sig"), undefined, "malformed refused");
  assert.equal(tokens.verify(issued.token.replace("rv1.", "rv2.")), undefined);
  assert.equal(
    new RemoteViewSessionTokens(Buffer.alloc(32, 8), () => now).verify(issued.token),
    undefined,
  );
  now = 501_000;
  assert.equal(tokens.verify(issued.token), undefined, "expired token refused");

  const tickets = new RemoteViewTicketStore(() => now);
  const ticket = tickets.issue("sess-1", issued.token, 1_000);
  assert.equal(tickets.peek(ticket.ticket)?.sessionId, "sess-1", "preview peek does not consume");
  assert.equal(tickets.peek(ticket.ticket)?.token, issued.token);
  assert.equal(tickets.size, 1);
  const spent = tickets.consume(ticket.ticket);
  assert.equal(spent?.sessionId, "sess-1");
  assert.equal(tickets.consume(ticket.ticket), undefined, "single-use ticket cannot be replayed");
  const expiring = tickets.issue("sess-2", "tok-2", 10);
  now += 11;
  assert.equal(tickets.peek(expiring.ticket), undefined, "expired ticket refused");
  assert.equal(tickets.consume(expiring.ticket), undefined);
  const revoked = tickets.issue("sess-3", "tok-3", 60_000);
  tickets.revokeSession("sess-3");
  assert.equal(tickets.peek(revoked.ticket), undefined, "revoked session tickets are gone");

  const resolved = resolveRemoteViewConfig({});
  const env = resolved.config;
  assert.equal(env.bearerTokens.length, 1, "a random daemon token is generated");
  assert.ok(env.bearerTokens[0].token.length >= 32);
  assert.equal(resolved.generatedToken, env.bearerTokens[0].token);
  assert.equal(env.ticketTtlMs, 30_000);
  assert.equal(env.maxFrameBytes, 512 * 1024);
  assert.equal(env.drainMs, 100);
  assert.throws(
    () =>
      resolveRemoteViewConfig({ GRAFT_REMOTE_VIEW_TOKEN: "x", GRAFT_REMOTE_VIEW_SCOPES: "root" }),
    /scopes/,
  );
  assert.throws(() => resolveRemoteViewConfig({ GRAFT_REMOTE_VIEW_BIND: "0.0.0.0" }), /REFUSED/);
});

const viewport = { width: 1000, height: 500, deviceScaleFactor: 1 };
const fence = { seq: 1, epoch: "epoch-1", targetGen: 2, viewportGen: 3 };

test("input mapping: mouse, wheel, scaling and fence validation", () => {
  const click = parseRemoteViewMessage(
    { ...fence, type: "mouse", action: "click", fx: 0.5, fy: 0.25, button: "right", clickCount: 2 },
    viewport,
  );
  assert.equal(click.kind, "input");
  assert.deepEqual(click.fence, fence);
  assert.equal(click.commands.length, 2);
  assert.deepEqual(click.commands[0], {
    method: "Input.dispatchMouseEvent",
    params: {
      type: "mousePressed",
      x: 500,
      y: 125,
      button: "right",
      clickCount: 2,
      buttons: 2,
    },
  });
  assert.equal(click.commands[1].params.buttons, 0);

  const move = parseRemoteViewMessage(
    { type: "mouse", action: "move", fx: 2, fy: -1, buttons: 1 },
    viewport,
  );
  assert.equal(move.commands[0].params.x, 999, "fraction is clamped into the frame");
  assert.equal(move.commands[0].params.y, 0);
  assert.equal(move.commands[0].params.buttons, 1);

  const wheel = parseRemoteViewMessage(
    { type: "mouse", action: "wheel", fx: 0.5, fy: 0.5, deltaX: 99999, deltaY: -99999 },
    viewport,
  );
  assert.equal(wheel.commands[0].params.type, "mouseWheel");
  assert.equal(wheel.commands[0].params.deltaX, 2000);
  assert.equal(wheel.commands[0].params.deltaY, -2000);

  const scaled = parseRemoteViewMessage(
    { type: "mouse", action: "down", fx: 0.5, fy: 0.5 },
    { width: 2000, height: 1000, deviceScaleFactor: 2 },
  );
  assert.equal(scaled.commands[0].params.x, 500);
  assert.equal(scaled.commands[0].params.y, 250);

  assert.throws(
    () => parseRemoteViewMessage({ type: "mouse", action: "move", fx: NaN, fy: 0 }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );
  assert.throws(
    () => parseRemoteViewMessage({ type: "mouse", action: "hover", fx: 0, fy: 0 }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );
  assert.throws(
    () => parseRemoteViewMessage({ type: "mouse", action: "down", fx: 0, fy: 0, clickCount: 99 }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );
  assert.throws(() => parseRemoteViewMessage({ type: "ping", seq: 0 }), /sequence/);
  assert.throws(() => parseRemoteViewMessage({ type: "ping", seq: 1.5 }), /sequence/);
  assert.throws(() => parseRemoteViewMessage({ type: "ping", epoch: "" }), /epoch/);
  assert.throws(() => parseRemoteViewMessage({ type: "ping", targetGen: -1 }), /target generation/);
  assert.throws(
    () => parseRemoteViewMessage({ type: "ping", viewportGen: "x" }),
    /viewport generation/,
  );
});

test("input mapping: keyboard, paste chords and text insertion", () => {
  const typed = parseRemoteViewMessage({
    type: "key",
    action: "down",
    key: "a",
    code: "KeyA",
    text: "a",
    modifiers: 2,
  });
  assert.equal(typed.commands[0].params.type, "keyDown");
  assert.equal(typed.commands[0].params.text, "a");
  assert.equal(typed.commands[0].params.modifiers, 2);
  assert.equal(typed.commands[0].params.windowsVirtualKeyCode, 65);
  const pasteChord = parseRemoteViewMessage({
    type: "key",
    action: "down",
    key: "v",
    code: "KeyV",
    modifiers: 4,
  });
  assert.equal(pasteChord.commands[0].params.type, "rawKeyDown");
  assert.deepEqual(pasteChord.commands[0].params.commands, ["paste"]);
  const pasted = parseRemoteViewMessage({ type: "paste", text: "clipboard secret" });
  assert.deepEqual(pasted.commands[0], {
    method: "Input.insertText",
    params: { text: "clipboard secret" },
  });
  assert.deepEqual(parseRemoteViewMessage({ type: "text", text: "ime text" }).commands[0], {
    method: "Input.insertText",
    params: { text: "ime text" },
  });
  assert.deepEqual(parseRemoteViewMessage({ type: "insertText", text: "a" }).commands[0], {
    method: "Input.insertText",
    params: { text: "a" },
  });
  assert.deepEqual(parseRemoteViewMessage({ type: "paste", text: "" }).commands, []);
  const overlong = "x".repeat(9000);
  assert.throws(
    () => parseRemoteViewMessage({ type: "paste", text: overlong }),
    (error) => !String(error.message).includes(overlong) && /too large/.test(error.message),
  );
  assert.throws(
    () =>
      parseRemoteViewMessage({ type: "key", action: "down", key: "x".repeat(100), text: "SECRET" }),
    (error) => !String(error.message).includes("SECRET"),
  );
  assert.equal(virtualKeyCode("Enter"), 13);
  assert.equal(virtualKeyCode("a", "KeyA"), 65);
});

test("input mapping: touch, navigation sanitization and tab switching", () => {
  const touch = parseRemoteViewMessage(
    {
      type: "touch",
      action: "start",
      points: [
        { fx: 0.25, fy: 0.75, id: 3 },
        { fx: 0.5, fy: 0.5, id: 4 },
      ],
    },
    viewport,
  );
  assert.equal(touch.commands[0].params.type, "touchStart");
  assert.deepEqual(touch.commands[0].params.touchPoints, [
    { x: 250, y: 375, id: 3 },
    { x: 500, y: 250, id: 4 },
  ]);
  assert.throws(
    () =>
      parseRemoteViewMessage({
        type: "touch",
        action: "start",
        points: Array(11).fill({ fx: 0, fy: 0 }),
      }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );

  assert.equal(sanitizeNavigationUrl("example.com/path"), "https://example.com/path");
  assert.equal(sanitizeNavigationUrl(" http://Example.com "), "http://example.com/");
  assert.throws(() => sanitizeNavigationUrl("javascript:alert(1)"), /http or https/);
  assert.throws(() => sanitizeNavigationUrl("data:text/html,x"), /http or https/);
  assert.throws(() => sanitizeNavigationUrl("file:///etc/passwd"), /http or https/);
  assert.throws(() => sanitizeNavigationUrl("chrome://settings"), /http or https/);
  assert.throws(() => sanitizeNavigationUrl("//evil.example"), /scheme/);
  assert.throws(() => sanitizeNavigationUrl("https://x/\nsecret"), /control/);
  assert.throws(() => sanitizeNavigationUrl(`https://x/${"a".repeat(3000)}`), /invalid|long/);
  assert.equal(parseRemoteViewMessage({ type: "nav", action: "back" }).kind, "back");
  assert.equal(parseRemoteViewMessage({ type: "nav", action: "forward" }).kind, "forward");
  assert.equal(parseRemoteViewMessage({ type: "nav", action: "reload" }).kind, "reload");
  const nav = parseRemoteViewMessage({ type: "nav", action: "goto", url: "example.com" });
  assert.equal(nav.kind, "navigate");
  assert.equal(nav.url, "https://example.com/");
  assert.deepEqual(parseRemoteViewMessage({ type: "tab", action: "switch", tabId: 12 }), {
    kind: "tab-switch",
    tabId: 12,
    fence: {},
  });
  assert.throws(
    () => parseRemoteViewMessage({ type: "tab", action: "switch", tabId: -1 }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );
  assert.throws(
    () => parseRemoteViewMessage({ type: "tab", action: "close", tabId: 1 }),
    /INVALID_REMOTE_VIEW_INPUT/,
  );
  assert.equal(parseRemoteViewMessage({ type: "takeover" }).kind, "takeover");
  assert.equal(parseRemoteViewMessage({ type: "handback" }).kind, "handback");
  assert.equal(parseRemoteViewMessage({ type: "ping" }).kind, "ping");
  assert.throws(() => parseRemoteViewMessage({ type: "nope" }), /unknown message type/);
});

function makeScreencastHarness() {
  let now = 0;
  const restarts = [];
  const controller = new RemoteViewScreencast(
    {
      format: "webp",
      quality: 80,
      minQuality: 30,
      maxWidth: 1200,
      maxHeight: 800,
      minFps: 2,
      maxFps: 10,
      highWaterBytes: 64 * 1024,
      maxFrameBytes: 16 * 1024,
      envelope: () => ({ epoch: "e1", targetGen: 2, frameSeq: 9 }),
      now: () => now,
    },
    (params) => restarts.push(params),
  );
  const sent = [];
  const sink = {
    buffered: 0,
    bufferedAmount() {
      return this.buffered;
    },
    send(message) {
      sent.push(message);
      return true;
    },
  };
  const frame = (id, extra = {}, data = "AAAA") => ({
    data,
    sessionId: id,
    metadata: { deviceWidth: 1000, deviceHeight: 500, deviceScaleFactor: 1, ...extra },
  });
  return {
    controller,
    sent,
    sink,
    frame,
    restarts,
    setNow: (value) => {
      now = value;
    },
  };
}

test("screencast: bounded latest-frame queue, ACK every frame and backpressure", () => {
  const h = makeScreencastHarness();
  const { controller, sent, sink, frame } = h;
  assert.deepEqual(controller.startParams(), {
    format: "webp",
    quality: 80,
    maxWidth: 1200,
    maxHeight: 800,
    everyNthFrame: 1,
  });
  const first = controller.handleFrame(frame(1), undefined, sink);
  assert.equal(first.sent, true);
  assert.equal(first.ackSessionId, 1);
  assert.equal(sent[0].type, "frame");
  assert.equal(sent[0].format, "webp");
  assert.equal(sent[0].epoch, "e1");
  assert.equal(sent[0].targetGen, 2);
  assert.equal(sent[0].frameSeq, 9);
  assert.equal(sent[0].metadata.deviceWidth, 1000);

  h.setNow(10);
  const throttled = controller.handleFrame(frame(2), undefined, sink);
  assert.equal(throttled.sent, false);
  assert.equal(throttled.dropped, "throttle");
  assert.equal(throttled.ackSessionId, 2, "throttled frames are still acknowledged");

  h.setNow(100);
  const second = controller.handleFrame(frame(3), undefined, sink);
  assert.equal(second.sent, true);
  assert.equal(sent.length, 2);

  const invalid = controller.handleFrame({ data: "", sessionId: 4 }, undefined, sink);
  assert.equal(invalid.dropped, "invalid");
  assert.equal(invalid.ackSessionId, 4);

  // Backpressure keeps only the latest pending frame; a newer frame replaces the older one.
  h.setNow(200);
  sink.buffered = 70_000;
  const queued1 = controller.handleFrame(frame(5), undefined, sink);
  assert.equal(queued1.dropped, "backpressure");
  assert.equal(queued1.queued, true);
  assert.equal(queued1.ackSessionId, 5);
  assert.equal(controller.stats().pending, true, "queue holds one latest frame");
  const queued2 = controller.handleFrame(frame(6), undefined, sink);
  assert.equal(queued2.dropped, "stale");
  assert.equal(queued2.queued, true);
  assert.equal(queued2.ackSessionId, 6);
  assert.equal(controller.stats().staleDrops, 1, "older pending frame dropped as stale");
  assert.equal(controller.stats().pending, true);
  sink.buffered = 0;
  const at = 1_050;
  h.setNow(at);
  assert.equal(controller.flush(sink, at), true, "flush sends the latest pending frame");
  assert.equal(sent[sent.length - 1].sessionId, 6);
  assert.equal(controller.stats().pending, false);
  assert.equal(controller.flush(sink, at), false, "queue is now empty");
});

test("screencast: oversized frames adapt size/FPS and clean windows recover", () => {
  const h = makeScreencastHarness();
  const { controller, sink, frame, restarts } = h;
  // Oversized frames are never forwarded, are ACKed, and shrink quality/FPS/capture size.
  const oversized = controller.handleFrame(
    frame(7, {}, "Z".repeat(16 * 1024 + 1)),
    undefined,
    sink,
  );
  assert.equal(oversized.sent, false);
  assert.equal(oversized.dropped, "oversized");
  assert.equal(oversized.ackSessionId, 7);
  assert.ok(controller.stats().sizeDrops >= 1);
  assert.ok(controller.stats().quality < 80, "quality adapts down");
  assert.ok(controller.stats().fps < 10, "fps adapts down");
  assert.ok(controller.stats().scale < 1, "capture size adapts down");
  assert.ok(controller.stats().maxWidth < 1200);
  assert.ok(restarts.length >= 1);
  assert.ok(restarts[restarts.length - 1].quality <= controller.stats().quality);

  // Clean windows recover quality and FPS.
  let time = 0;
  let id = 10;
  for (let window = 0; window < 12; window++) {
    for (let i = 0; i < 4; i++) {
      time += 100;
      h.setNow(time);
      controller.handleFrame(frame(id++), undefined, sink);
    }
  }
  assert.ok(controller.stats().quality > 60, "quality recovers after clean windows");
  assert.ok(controller.stats().fps > 5, "fps recovers after clean windows");
  controller.reset();
  assert.equal(controller.stats().quality, 80);
  assert.equal(controller.stats().fps, 10);
  assert.equal(controller.stats().scale, 1);
  assert.equal(controller.stats().pending, false);
});

test("redaction strips bearer, signed-session, ticket and query tokens from diagnostic lines", () => {
  const signed = "rv1.eyJzaWQiOiJ4In0.signature_part";
  const line = redactSecrets(
    `Authorization: Bearer super-secret-token url /remote-view/ws?token=${signed}&t=abc123 ticket=tkt_secret extra`,
    ["super-secret-token"],
  );
  assert.equal(line.includes("super-secret-token"), false);
  assert.equal(line.includes(signed), false);
  assert.equal(line.includes("abc123"), false);
  assert.equal(line.includes("tkt_secret"), false);
  assert.match(line, /Bearer \[redacted\]/);
  assert.match(line, /token=\[redacted\]/);
  assert.match(line, /ticket=\[redacted\]/);
  assert.equal(
    redactSecrets("token " + signed).includes(signed),
    false,
    "a bare signed token is redacted",
  );
  assert.match(redactSecrets("token " + signed), /rv1\.\[redacted\]/);
});
