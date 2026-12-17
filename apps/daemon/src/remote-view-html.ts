// The remote-view page: a mobile-friendly interactive viewer with a tab strip, navigation
// controls, URL bar, live screencast, and Pause Agent / Take Over plus Hand Back buttons.
// No external scripts, styles, or fonts. The bearer token is typed into the page, sent only in
// an Authorization header with an anti-CSRF header, exchanged for a single-use ticket and then
// an HttpOnly SameSite cookie; no token ever appears in a URL, fragment, storage, or log.
// Input uses one pointer path (touch or mouse), a hidden keyboard/IME bridge, and fenced
// epoch/sequence/target/viewport fields.

export const REMOTE_VIEW_LOGIN_MATRIX: ReadonlyArray<{
  readonly method: string;
  readonly support: "works" | "limited" | "unsupported";
  readonly note: string;
}> = [
  {
    method: "Username and password forms",
    support: "works",
    note: "Typed directly into the page; password managers are not involved.",
  },
  {
    method: "Email or SMS one-time codes",
    support: "works",
    note: "Type the code manually in the remote view.",
  },
  {
    method: "Authenticator app (TOTP) codes",
    support: "works",
    note: "Type the current code manually in the remote view.",
  },
  {
    method: "Same-device passkeys / security keys",
    support: "limited",
    note: "Only when Chrome can show its own WebAuthn prompt on the host; CDP cannot promise hardware passkeys.",
  },
  {
    method: "Google cross-device passkeys",
    support: "limited",
    note: "May need Bluetooth proximity and a host-side Chrome prompt; not guaranteed over remote view.",
  },
  {
    method: "Native Chrome OS dialogs, OS keychain, or browser-level prompts",
    support: "unsupported",
    note: "CDP cannot drive native Chrome or operating-system dialogs; finish those on the host machine.",
  },
];

const STYLE = `
:root{color-scheme:dark;
--graft-font:Geist,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",sans-serif;
--graft-shell:#141414;--graft-surface:#171717;--graft-surface-raised:#1f1f1f;
--graft-text:#f2f2f2;--graft-muted:#9b9b9b;--graft-faint:#8f8f8f;
--graft-line:rgb(255 255 255 / 9%);--graft-accent:#f2f2f2;--graft-accent-ink:#141414;
--graft-needs:#f5a623;--graft-error:#c98b7e;--graft-s-1:4px;--graft-s-2:8px;--graft-s-3:12px;--graft-s-4:16px;
--graft-r-sm:8px;--graft-r-full:999px;
--graft-focus-ring:0 0 0 2px var(--graft-shell),0 0 0 4px color-mix(in srgb,var(--graft-accent) 70%,transparent)}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--graft-shell);color:var(--graft-text);font:13.5px/1.45 var(--graft-font);overflow:hidden;-webkit-text-size-adjust:100%}
#app{display:flex;flex-direction:column;height:100dvh;height:100vh;min-height:0}
header{flex:none;background:var(--graft-surface);border-bottom:1px solid var(--graft-line);padding:var(--graft-s-2) var(--graft-s-3);display:grid;gap:var(--graft-s-2)}
#tabs{display:flex;gap:var(--graft-s-1);overflow-x:auto;scrollbar-width:thin;padding-bottom:2px}
.tab{flex:0 0 auto;max-width:220px;height:32px;padding:0 var(--graft-s-3);border:1px solid var(--graft-line);border-radius:var(--graft-r-sm);background:transparent;color:var(--graft-muted);font:inherit;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.tab.active{background:var(--graft-surface-raised);color:var(--graft-text);border-color:rgb(255 255 255 / 22%)}
#nav{display:flex;gap:var(--graft-s-1);align-items:center;min-width:0}
#nav button{flex:none;width:34px;height:34px;border:1px solid var(--graft-line);border-radius:var(--graft-r-sm);background:transparent;color:var(--graft-text);font:inherit;font-size:15px;cursor:pointer}
#url-form{display:flex;flex:1 1 auto;min-width:0;gap:var(--graft-s-1)}
#url{flex:1 1 auto;min-width:0;height:34px;padding:0 var(--graft-s-3);border:1px solid var(--graft-line);border-radius:var(--graft-r-sm);background:var(--graft-shell);color:var(--graft-text);font:inherit;font-size:12.5px}
#url-go{flex:none;height:34px;padding:0 var(--graft-s-3);border:0;border-radius:var(--graft-r-sm);background:var(--graft-accent);color:var(--graft-accent-ink);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
#controls{display:flex;flex-wrap:wrap;gap:var(--graft-s-2);align-items:center;min-width:0}
#status{font-size:12px;color:var(--graft-muted);margin-right:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#status.live{color:var(--graft-text)}
#status.needs{color:var(--graft-needs)}
#controls button{height:32px;padding:0 var(--graft-s-3);border:1px solid var(--graft-line);border-radius:var(--graft-r-full);background:transparent;color:var(--graft-text);font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
#takeover{background:var(--graft-accent);color:var(--graft-accent-ink);border-color:transparent}
#controls button:disabled{opacity:.45;cursor:default}
#controls button:focus-visible,#nav button:focus-visible,#url:focus-visible,.tab:focus-visible{outline:none;box-shadow:var(--graft-focus-ring)}
#stage{position:relative;flex:1 1 auto;min-height:0;background:#0c0c0c;overflow:hidden}
#screen{width:100%;height:100%;display:block;object-fit:contain;background:var(--graft-surface-raised);touch-action:none;user-select:none;-webkit-user-select:none;-webkit-user-drag:none}
#key-bridge{position:absolute;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;pointer-events:none;background:transparent;color:transparent;caret-color:transparent;resize:none;overflow:hidden}
.overlay{position:absolute;inset:0;display:grid;place-items:center;padding:var(--graft-s-4);background:rgb(12 12 12 / 88%);z-index:3;overflow:auto}
.panel{width:min(380px,100%);display:grid;gap:var(--graft-s-3);padding:var(--graft-s-4);border:1px solid var(--graft-line);border-radius:12px;background:var(--graft-surface);box-shadow:0 8px 24px rgb(0 0 0 / 35%)}
.panel h1{font-size:15px;margin:0;font-weight:600}
.panel p{margin:0;color:var(--graft-muted);font-size:12.5px}
.panel input{height:38px;padding:0 var(--graft-s-3);border:1px solid var(--graft-line);border-radius:var(--graft-r-sm);background:var(--graft-shell);color:var(--graft-text);font:inherit}
.panel button{height:38px;border:0;border-radius:var(--graft-r-sm);background:var(--graft-accent);color:var(--graft-accent-ink);font:inherit;font-weight:600;cursor:pointer}
.panel .err{color:var(--graft-error);font-size:12px;min-height:16px}
#login-help{font-size:12px;color:var(--graft-muted)}
#login-help summary{cursor:pointer;color:var(--graft-text)}
#login-help ul{margin:var(--graft-s-2) 0 0;padding-left:18px;display:grid;gap:4px}
#login-help li strong{color:var(--graft-text)}
[hidden]{display:none!important}
@media (pointer:coarse){#nav button,.tab,#controls button,#url,#url-go{min-height:40px}#nav button{width:40px}.tab{height:40px}}
@media (max-width:520px){header{padding:var(--graft-s-2)}#controls{gap:var(--graft-s-1)}#status{flex:1 1 100%}}
`;

const SCRIPT = `
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var img = $("screen"), statusEl = $("status"), tabsEl = $("tabs");
  var urlInput = $("url"), takeoverBtn = $("takeover"), handbackBtn = $("handback");
  var disconnectBtn = $("disconnect"), bridge = $("key-bridge");
  var authOverlay = $("auth"), lockedOverlay = $("locked"), lockedMsg = $("locked-msg");
  var tokenInput = $("token-input"), authErr = $("auth-err");
  var csrfMeta = document.querySelector('meta[name="graft-csrf"]');
  var csrf = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";
  var socket = null, currentTabId = null, mode = "agent", paused = false;
  var epoch = "", targetGen = 0, viewportGen = 0, seq = 0, expiryTimer = null;
  var activeTouches = new Map(), longPressTimer = null, touchMoved = false;
  var moveTimer = null, pendingMove = null, heldKeys = new Map(), composing = false;
  var lastPointer = null;

  function setStatus(text, tone) {
    statusEl.textContent = text;
    statusEl.className = tone || "";
  }
  function showAuth(message) {
    lockedOverlay.hidden = true;
    authOverlay.hidden = false;
    authErr.textContent = message || "";
    setStatus("Locked", "needs");
    tokenInput.focus();
  }
  function showLocked(message) {
    authOverlay.hidden = true;
    lockedOverlay.hidden = false;
    lockedMsg.textContent = message || "Session locked.";
    setStatus("Locked", "needs");
  }
  function hideOverlays() {
    authOverlay.hidden = true;
    lockedOverlay.hidden = true;
  }
  function send(body) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    seq += 1;
    body.seq = seq;
    body.epoch = epoch;
    body.targetGen = targetGen;
    body.viewportGen = viewportGen;
    socket.send(JSON.stringify(body));
    return true;
  }
  function postJson(path, body, extraHeaders) {
    var headers = { "content-type": "application/json", "x-graft-csrf": csrf };
    if (extraHeaders) for (var key in extraHeaders) headers[key] = extraHeaders[key];
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: headers,
      body: JSON.stringify(body || {})
    }).then(function (response) {
      if (!response.ok) throw new Error("request refused");
      return response.json();
    });
  }

  function renderTabs(tabs) {
    var list = Array.isArray(tabs) ? tabs : [];
    tabsEl.replaceChildren();
    for (var i = 0; i < list.length; i++) {
      (function (tab) {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "tab" + (tab.tabId === currentTabId ? " active" : "");
        button.textContent = tab.title || tab.url || ("Tab " + tab.tabId);
        button.title = tab.title || tab.url || "";
        button.addEventListener("click", function () {
          send({ type: "tab", action: "switch", tabId: tab.tabId });
        });
        tabsEl.appendChild(button);
      })(list[i]);
    }
  }

  function applyState(msg) {
    if (!msg) return;
    if (typeof msg.epoch === "string") epoch = msg.epoch;
    if (typeof msg.targetGen === "number") targetGen = msg.targetGen;
    if (typeof msg.viewportGen === "number") viewportGen = msg.viewportGen;
    if (msg.tabs) renderTabs(msg.tabs);
    if (typeof msg.tabId === "number") currentTabId = msg.tabId;
    if (typeof msg.url === "string" && document.activeElement !== urlInput) urlInput.value = msg.url;
    if (msg.mode === "user" || msg.mode === "agent") mode = msg.mode;
    if (typeof msg.paused === "boolean") paused = msg.paused;
    if (msg.mode || msg.paused !== undefined) {
      takeoverBtn.textContent = mode === "user" ? "Agent Paused" : "Pause Agent / Take Over";
      handbackBtn.disabled = mode !== "user";
      if (msg.draining) setStatus("Draining agent work", "needs");
      else if (mode === "user") setStatus("You have control", "needs");
      else if (msg.state !== "browser-disconnected") setStatus("Live", "live");
    }
    if (msg.state === "browser-disconnected") setStatus("Reconnecting", "needs");
    else if (msg.state === "locked") {
      showLocked("Session locked (" + (msg.reason || "idle") + ").");
      if (socket) { try { socket.close(); } catch (e) { /* ignore */ } }
    } else if (msg.state === "live" && mode !== "user") setStatus("Live", "live");
    if (typeof msg.idleTimeoutMs === "number") scheduleExpiry(msg.expiresAt, msg.idleTimeoutMs);
  }

  function scheduleExpiry(expiresAt, idleMs) {
    if (expiryTimer) clearTimeout(expiryTimer);
    if (typeof expiresAt !== "number" || typeof idleMs !== "number") return;
    var wait = Math.max(1000, expiresAt - Date.now());
    expiryTimer = setTimeout(function () {
      showLocked("Session expired. Unlock to reconnect.");
    }, wait);
  }

  function connect() {
    seq = 0;
    var scheme = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(scheme + "//" + location.host + "/remote-view/ws");
    socket.addEventListener("open", function () {
      hideOverlays();
      setStatus("Live", "live");
      bridge.focus({ preventScroll: true });
    });
    socket.addEventListener("close", function (event) {
      socket = null;
      releaseHeld();
      if (event && event.code === 4001) showLocked("Session locked. Unlock to reconnect.");
      else showLocked("Disconnected. Unlock to reconnect.");
    });
    socket.addEventListener("error", function () { setStatus("Reconnecting", "needs"); });
    socket.addEventListener("message", function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.type === "frame") {
        if (msg.epoch && msg.epoch !== epoch) return;
        if (typeof msg.targetGen === "number" && msg.targetGen !== targetGen) return;
        if (typeof msg.viewportGen === "number" && msg.viewportGen !== viewportGen) return;
        img.src = "data:image/" + (msg.format || "jpeg") + ";base64," + msg.data;
        if (mode !== "user") setStatus("Live", "live");
      } else if (msg.type === "state") {
        applyState(msg);
      } else if (msg.type === "error") {
        setStatus(msg.message ? ("Refused: " + msg.message) : "Refused", "needs");
      }
    });
  }

  function start(token) {
    if (!token) { showAuth(""); return; }
    if (socket) { try { socket.close(); } catch (e) { /* ignore */ } socket = null; }
    postJson("/remote-view/api/session", {}, { "authorization": "Bearer " + token }).then(function (data) {
      if (!data || typeof data.ticket !== "string") throw new Error("refused");
      var ticket = data.ticket;
      applyState({ tabs: data.tabs, tabId: data.tabId, mode: data.mode, paused: Boolean(data.leaseHeld), state: "waiting", expiresAt: data.expiresAt, idleTimeoutMs: data.idleTimeoutMs, epoch: data.epoch, targetGen: data.targetGen, viewportGen: data.viewportGen });
      return postJson("/remote-view/api/exchange", { ticket: ticket });
    }).then(function () {
      connect();
    }).catch(function () {
      showAuth("Access token was refused.");
    });
  }

  authOverlay.addEventListener("submit", function (event) {
    event.preventDefault();
    var value = tokenInput.value.trim();
    tokenInput.value = "";
    if (!value) { authErr.textContent = "Enter an access token."; return; }
    authErr.textContent = "";
    start(value);
  });
  $("unlock-btn").addEventListener("click", function () { showAuth(""); });
  disconnectBtn.addEventListener("click", function () {
    postJson("/remote-view/api/revoke", {}).then(function () {
      showLocked("Session ended.");
    }).catch(function () {
      showLocked("Session ended.");
    });
  });

  $("back").addEventListener("click", function () { send({ type: "nav", action: "back" }); });
  $("forward").addEventListener("click", function () { send({ type: "nav", action: "forward" }); });
  $("reload").addEventListener("click", function () { send({ type: "nav", action: "reload" }); });
  $("url-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var value = urlInput.value.trim();
    if (value) send({ type: "nav", action: "goto", url: value });
  });
  takeoverBtn.addEventListener("click", function () { send({ type: "takeover" }); });
  handbackBtn.addEventListener("click", function () { send({ type: "handback" }); });

  function paintedRect() {
    var rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height || !img.naturalWidth || !img.naturalHeight) return null;
    var scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    var width = img.naturalWidth * scale, height = img.naturalHeight * scale;
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width: width, height: height };
  }
  function fractionFrom(clientX, clientY) {
    var rect = paintedRect();
    if (!rect) return null;
    return {
      fx: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      fy: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height))
    };
  }
  function fraction(event) { return fractionFrom(event.clientX, event.clientY); }
  function buttonOf(e) { return e.button === 2 ? "right" : e.button === 1 ? "middle" : "left"; }
  function touchPoints() {
    var out = [];
    activeTouches.forEach(function (point, id) { out.push({ fx: point.fx, fy: point.fy, id: id }); });
    return out;
  }
  function sendTouch(action) { send({ type: "touch", action: action, points: touchPoints() }); }
  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }
  img.addEventListener("dragstart", function (e) { e.preventDefault(); });
  img.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  img.addEventListener("pointerdown", function (e) {
    e.preventDefault();
    try { bridge.focus({ preventScroll: true }); } catch (err) { /* best effort */ }
    try { img.setPointerCapture(e.pointerId); } catch (err) { /* best effort */ }
    var p = fraction(e);
    if (!p) return;
    lastPointer = { pointerId: e.pointerId, fx: p.fx, fy: p.fy, type: e.pointerType };
    if (e.pointerType === "touch") {
      activeTouches.set(e.pointerId, p);
      touchMoved = false;
      sendTouch("start");
      clearLongPress();
      longPressTimer = setTimeout(function () {
        if (touchMoved || !activeTouches.has(e.pointerId)) return;
        send({ type: "mouse", action: "click", fx: p.fx, fy: p.fy, button: "right", clickCount: 1 });
      }, 550);
    } else {
      send({ type: "mouse", action: "down", fx: p.fx, fy: p.fy, button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
    }
  });
  function flushMove() {
    moveTimer = null;
    if (!pendingMove) return;
    var body = pendingMove; pendingMove = null; send(body);
  }
  img.addEventListener("pointermove", function (e) {
    var p = fraction(e);
    if (!p) return;
    if (e.pointerType === "touch") {
      if (!activeTouches.has(e.pointerId)) return;
      var previous = activeTouches.get(e.pointerId);
      if (Math.abs(p.fx - previous.fx) > 0.01 || Math.abs(p.fy - previous.fy) > 0.01) touchMoved = true;
      activeTouches.set(e.pointerId, p);
      pendingMove = { type: "touch", action: "move", points: touchPoints() };
    } else {
      pendingMove = { type: "mouse", action: "move", fx: p.fx, fy: p.fy, buttons: e.buttons || 0 };
    }
    if (!moveTimer) moveTimer = setTimeout(flushMove, 33);
  });
  function pointerEnd(e) {
    clearLongPress();
    if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
    pendingMove = null;
    try { img.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
    var p = fraction(e);
    if (e.pointerType === "touch") {
      activeTouches.delete(e.pointerId);
      send({ type: "touch", action: e.type === "pointercancel" ? "cancel" : "end", points: p ? [{ fx: p.fx, fy: p.fy, id: e.pointerId }] : [] });
    } else if (p) {
      send({ type: "mouse", action: "up", fx: p.fx, fy: p.fy, button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
    }
  }
  img.addEventListener("pointerup", pointerEnd);
  img.addEventListener("pointercancel", pointerEnd);
  img.addEventListener("wheel", function (e) {
    e.preventDefault();
    var p = fraction(e);
    if (p) send({ type: "mouse", action: "wheel", fx: p.fx, fy: p.fy, deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });
  addEventListener("resize", function () {
    if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
    pendingMove = null;
  });
  addEventListener("orientationchange", function () {
    if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
    pendingMove = null;
  });

  function isEditable(target) {
    if (!target || target === bridge) return false;
    if (target.isContentEditable) return true;
    var tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }
  function modifierBits(e) {
    return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  }
  function isPasteChord(e) {
    return (e.metaKey || e.ctrlKey) && typeof e.key === "string" && e.key.toLowerCase() === "v";
  }
  function isSpecialKey(key) {
    return key.length > 1 || key === "Enter" || key === "Escape" || key === "Tab" || key === "Backspace" || key === "Delete";
  }
  function releaseHeld() {
    if (!heldKeys.size) return;
    heldKeys.forEach(function (entry, code) {
      send({ type: "key", action: "up", key: entry.key, code: code, modifiers: 0 });
    });
    heldKeys.clear();
  }
  addEventListener("keydown", function (e) {
    if (isEditable(e.target) || composing || e.isComposing || e.key === "Process") return;
    if (isPasteChord(e)) return;
    var shortcut = e.ctrlKey || e.metaKey || e.altKey;
    if (!shortcut && !isSpecialKey(e.key)) return;
    e.preventDefault();
    var body = { type: "key", action: "down", key: e.key, code: e.code };
    var modifiers = modifierBits(e);
    if (modifiers) body.modifiers = modifiers;
    heldKeys.set(e.code || e.key, { key: e.key, code: e.code });
    send(body);
  });
  addEventListener("keyup", function (e) {
    if (isEditable(e.target) || composing || e.isComposing || e.key === "Process") return;
    if (isPasteChord(e)) return;
    var shortcut = e.ctrlKey || e.metaKey || e.altKey;
    if (!shortcut && !isSpecialKey(e.key)) return;
    var body = { type: "key", action: "up", key: e.key, code: e.code };
    var modifiers = modifierBits(e);
    if (modifiers) body.modifiers = modifiers;
    heldKeys.delete(e.code || e.key);
    send(body);
  });
  bridge.addEventListener("beforeinput", function (e) {
    if (composing) return;
    var inputType = e.inputType || "";
    if (inputType === "insertFromPaste") { e.preventDefault(); return; }
    e.preventDefault();
    if ((inputType === "insertText" || inputType === "insertReplacementText") && typeof e.data === "string" && e.data) {
      send({ type: "paste", text: e.data });
    } else if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
      send({ type: "key", action: "down", key: "Enter", code: "Enter" });
      send({ type: "key", action: "up", key: "Enter", code: "Enter" });
    } else if (inputType === "deleteContentBackward") {
      send({ type: "key", action: "down", key: "Backspace", code: "Backspace" });
      send({ type: "key", action: "up", key: "Backspace", code: "Backspace" });
    } else if (inputType === "deleteContentForward") {
      send({ type: "key", action: "down", key: "Delete", code: "Delete" });
      send({ type: "key", action: "up", key: "Delete", code: "Delete" });
    }
    bridge.value = "";
  });
  bridge.addEventListener("compositionstart", function () { composing = true; });
  bridge.addEventListener("compositionupdate", function () { composing = true; });
  bridge.addEventListener("compositionend", function (e) {
    composing = false;
    if (typeof e.data === "string" && e.data) send({ type: "paste", text: e.data });
    bridge.value = "";
  });
  function handlePaste(e) {
    if (isEditable(e.target)) return;
    e.preventDefault();
    var text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    if (text) send({ type: "paste", text: text });
    bridge.value = "";
  }
  addEventListener("paste", handlePaste);
  addEventListener("blur", releaseHeld);
  addEventListener("pagehide", releaseHeld);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") releaseHeld();
  });

  handbackBtn.disabled = true;
  function resume() {
    fetch("/remote-view/api/state", { credentials: "same-origin" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (data) {
        if (data && data.authenticated) { applyState(data); connect(); }
        else showAuth("");
      })
      .catch(function () { showAuth(""); });
  }
  resume();
})();
`;

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function loginMatrixHtml(): string {
  const items = REMOTE_VIEW_LOGIN_MATRIX.map(
    (entry) => `<li><strong>${entry.method}</strong> (${entry.support}): ${entry.note}</li>`,
  ).join("");
  return `<details id="login-help"><summary>Supported logins</summary><ul>${items}</ul></details>`;
}

export function remoteViewHtml(csrf: string): string {
  const safeCsrf = escapeAttr(csrf);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="graft-csrf" content="${safeCsrf}">
<title>Graft Remote View</title><style>${STYLE}</style></head>
<body><div id="app">
<header>
<div id="tabs" role="tablist" aria-label="Tabs"></div>
<div id="nav">
<button id="back" type="button" aria-label="Back" title="Back">&#8592;</button>
<button id="forward" type="button" aria-label="Forward" title="Forward">&#8594;</button>
<button id="reload" type="button" aria-label="Reload" title="Reload">&#8635;</button>
<form id="url-form"><input id="url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://example.com" aria-label="Address"><button id="url-go" type="submit">Go</button></form>
</div>
<div id="controls"><span id="status" role="status" aria-live="polite">Connecting</span>
<button id="takeover" type="button">Pause Agent / Take Over</button>
<button id="handback" type="button">Hand Back to Agent</button>
<button id="disconnect" type="button">Lock</button></div>
${loginMatrixHtml()}
</header>
<div id="stage"><img id="screen" alt="Live remote tab" draggable="false">
<textarea id="key-bridge" aria-hidden="true" tabindex="-1" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
<div id="auth" class="overlay" hidden><form class="panel" autocomplete="off"><h1>Remote View</h1><p>Enter the access token to connect to this Graft daemon.</p><input id="token-input" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Access token" aria-label="Access token"><div id="auth-err" class="err" role="alert"></div><button type="submit">Connect</button></form></div>
<div id="locked" class="overlay" hidden><div class="panel"><h1>Locked</h1><p id="locked-msg">Session locked.</p><button id="unlock-btn" type="button">Unlock</button></div></div>
</div>
</div>
<script>${SCRIPT}</script></body></html>`;
}
