// The honest reading of a tab Chrome refuses to debug because of another extension's
// chrome-extension:// frame: a signed-in dashboard's stray background frame, a login page's
// invisible frame, or a real visible password-manager popup. The wording the agent and the user
// see must follow that inspection, never a claim that a menu opened on its own.
import assert from "node:assert/strict";
import test from "node:test";

const { classifyExtensionFrames, extensionFrameBlockOutcome, honestExtensionFrameDetail } =
  await import("../dist/native-browser-extension-frame-diagnosis.js");
const { attachBlockHint } = await import("../dist/native-browser-attach-block.js");

const frame = (over = {}) => ({
  url: "chrome-extension://other/menu.html",
  left: 10,
  top: 100,
  width: 300,
  height: 200,
  visible: true,
  ...over,
});

const login = { loginForm: true, frames: [] };
const dashboard = { loginForm: false, frames: [] };

test("no foreign frame at all is 'none'", () => {
  assert.equal(classifyExtensionFrames(undefined), "none");
  assert.equal(classifyExtensionFrames({ loginForm: true, frames: [] }), "none");
});

test("a signed-in dashboard with only background frames is a stray frame, safe to evict", () => {
  assert.equal(
    classifyExtensionFrames({ ...dashboard, frames: [frame({ visible: false, height: 0 })] }),
    "stray_extension_frame",
  );
});

test("a login page with an invisible background frame is suspected, never a confirmed popup", () => {
  assert.equal(
    classifyExtensionFrames({ ...login, frames: [frame({ visible: false })] }),
    "extension_frame_suspected",
  );
});

test("a login page with a visible anchored frame is a confirmed popup", () => {
  assert.equal(classifyExtensionFrames({ ...login, frames: [frame()] }), "popup_confirmed");
  assert.equal(
    classifyExtensionFrames({ ...login, frames: [frame({ width: 5, height: 5 })] }),
    "extension_frame_suspected",
    "a sliver of frame is not a menu",
  );
});

test("the block outcome maps only a confirmed popup to popup_confirmed", () => {
  assert.equal(extensionFrameBlockOutcome("popup_confirmed"), "popup_confirmed");
  assert.equal(
    extensionFrameBlockOutcome("extension_frame_suspected"),
    "extension_frame_suspected",
  );
  assert.equal(extensionFrameBlockOutcome("stray_extension_frame"), "extension_frame_suspected");
  assert.equal(extensionFrameBlockOutcome("none"), "extension_frame_suspected");
});

test("honest wording names only what the inspection showed", () => {
  assert.match(
    honestExtensionFrameDetail("popup_confirmed"),
    /visible extension popup was confirmed/,
  );
  assert.match(
    honestExtensionFrameDetail("extension_frame_suspected"),
    /no visible popup menu was confirmed/,
  );
  assert.match(
    honestExtensionFrameDetail("stray_extension_frame_evicted"),
    /stray background extension frame was removed/,
  );
  assert.match(honestExtensionFrameDetail("click_not_sent"), /click was not sent/);
  assert.match(honestExtensionFrameDetail("click_delivered"), /loopback debugger fallback/);
});

test("the attach-block hint follows the inspected outcome too", () => {
  const suspected = attachBlockHint("extension-frame", true, "extension_frame_suspected");
  assert.match(suspected, /no visible popup menu was confirmed/);
  assert.doesNotMatch(suspected, /visible extension popup was confirmed/);
  const confirmed = attachBlockHint("extension-frame", true, "popup_confirmed");
  assert.match(confirmed, /visible extension popup was confirmed/);
  assert.doesNotMatch(confirmed, /no visible popup menu was confirmed/);
});
