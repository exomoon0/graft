// The remote-view page markup: mobile-friendly controls, tab strip, URL bar, takeover/handback,
// local-only assets, CSRF/cookie exchange without query tokens, keyboard bridge, pointer/touch
// path, fencing fields, and the honest supported-login matrix.
import assert from "node:assert/strict";
import test from "node:test";
import { REMOTE_VIEW_LOGIN_MATRIX, remoteViewHtml } from "../dist/remote-view-html.js";

test("remote-view page carries responsive controls, tab strip, URL bar and takeover/handback", () => {
  const html = remoteViewHtml("csrf-request-id");
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1/);
  assert.match(html, /id="tabs"[^>]*role="tablist"/, "tab strip is present");
  assert.match(html, /id="back"[^>]*aria-label="Back"/);
  assert.match(html, /id="forward"[^>]*aria-label="Forward"/);
  assert.match(html, /id="reload"[^>]*aria-label="Reload"/);
  assert.match(html, /id="url-form"/, "URL bar form is present");
  assert.match(html, /id="url"[^>]*inputmode="url"/, "URL input is mobile-friendly");
  assert.match(html, /id="screen"[^>]*alt="Live remote tab"/, "screencast image is present");
  assert.match(html, />Pause Agent \/ Take Over</, "takeover button is labelled");
  assert.match(html, />Hand Back to Agent</, "handback button is labelled");
  assert.match(html, /id="auth"[^>]*hidden/, "token entry overlay is present");
  assert.match(html, /id="locked"[^>]*hidden/, "locked overlay is present");
  assert.match(html, /height:100dvh/, "mobile viewport height is handled");
  assert.match(html, /@media \(max-width:520px\)/, "responsive small-screen layout");
  assert.match(html, /@media \(pointer:coarse\)/, "touch target sizing");
  assert.match(html, /<meta name="graft-csrf" content="csrf-request-id">/);
  assert.match(html, /id="key-bridge"/, "hidden keyboard/IME bridge is present");
  assert.match(html, /id="login-help"/, "supported login matrix is in the page");
  assert.equal(REMOTE_VIEW_LOGIN_MATRIX.length >= 6, true);
});

test("remote-view page has no URL tokens, uses CSRF + cookies, and maps polished input", () => {
  const html = remoteViewHtml("csrf-value");
  assert.doesNotMatch(html, /<script[^>]+src=/, "no external scripts");
  assert.doesNotMatch(html, /<link[^>]+href=/, "no external styles or fonts");
  assert.doesNotMatch(html, /console\.(log|info|warn|error|debug)/, "nothing is logged");
  assert.doesNotMatch(html, /localStorage|sessionStorage|indexedDB/, "no token storage");
  assert.doesNotMatch(html, /location\.hash/, "no bearer token in the fragment");
  assert.doesNotMatch(html, /searchParams/, "no query-string token reading");
  assert.doesNotMatch(html, /\/remote-view\/ws\?token=/, "WebSocket never carries a query token");
  assert.match(html, /\/remote-view\/ws"/, "WebSocket uses the HttpOnly session cookie");
  assert.match(html, /"x-graft-csrf": csrf/, "POSTs carry the anti-CSRF header");
  assert.match(html, /"authorization": "Bearer " \+ token/, "bearer token is sent in a header");
  assert.match(html, /\/remote-view\/api\/session/, "session creation endpoint is used");
  assert.match(html, /\/remote-view\/api\/exchange/, "single-use ticket exchange is used");
  assert.match(html, /body\.seq = seq;/, "fenced sequence is sent");
  assert.match(html, /body\.epoch = epoch;/, "fenced epoch is sent");
  assert.match(html, /body\.targetGen = targetGen;/, "fenced target generation is sent");
  assert.match(html, /body\.viewportGen = viewportGen;/, "fenced viewport generation is sent");
  assert.match(html, /msg\.epoch !== epoch/, "stale-epoch frames are dropped");
  assert.match(html, /msg\.targetGen !== targetGen/, "stale-target frames are dropped");
  assert.match(html, /msg\.viewportGen !== viewportGen/, "stale-viewport frames are dropped");
  assert.match(html, /function paintedRect\(\)/, "frame coordinates map through the painted rect");
  assert.match(html, /function modifierBits\(e\)/, "keyboard modifiers are forwarded");
  assert.match(html, /addEventListener\("beforeinput"/, "keyboard input uses beforeinput");
  assert.match(html, /addEventListener\("compositionstart"/, "IME composition is handled");
  assert.match(html, /addEventListener\("compositionend"/, "IME composition commits once");
  assert.match(html, /function releaseHeld\(\)/, "stuck modifiers are released on blur/hide");
  assert.match(
    html,
    /addEventListener\("pointerdown"/,
    "single pointer path handles mouse and touch",
  );
  assert.doesNotMatch(html, /addEventListener\("touchstart"/, "no duplicate touch path");
  assert.match(html, /addEventListener\("wheel"/, "wheel scrolling is forwarded");
  assert.match(html, /addEventListener\("orientationchange"/, "rotation resets pending moves");
  assert.match(html, /longPressTimer = setTimeout/, "long-press is handled");
  assert.match(html, /activeTouches/, "pinch/drag multi-touch is handled");
  assert.match(html, /type: "takeover"/, "takeover message is sent");
  assert.match(html, /type: "handback"/, "handback message is sent");
  assert.match(html, /type: "tab", action: "switch"/, "tab switching message is sent");
  assert.match(html, /type: "nav", action: "goto"/, "URL navigation message is sent");
});

test("remote-view login matrix is honest about CDP limits", () => {
  const byMethod = new Map(REMOTE_VIEW_LOGIN_MATRIX.map((entry) => [entry.method, entry]));
  assert.equal(byMethod.get("Username and password forms")?.support, "works");
  assert.equal(byMethod.get("Email or SMS one-time codes")?.support, "works");
  assert.equal(byMethod.get("Authenticator app (TOTP) codes")?.support, "works");
  const passkeys = byMethod.get("Google cross-device passkeys");
  assert.equal(passkeys?.support, "limited");
  assert.match(passkeys?.note ?? "", /Bluetooth proximity/);
  const native = byMethod.get("Native Chrome OS dialogs, OS keychain, or browser-level prompts");
  assert.equal(native?.support, "unsupported");
  assert.match(native?.note ?? "", /CDP cannot drive native Chrome or operating-system dialogs/);
});
