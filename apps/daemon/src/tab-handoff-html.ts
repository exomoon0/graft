// The hand-off viewer page: the live cast fills the whole tab edge-to-edge, with one small
// floating pill (connection dot, status word, optional Expand/Keypad, Done, Hand Back, Revoke)
// that collapses to just the dot. Pointer/touch/keyboard capture maps clicks through the painted
// image rect (with adaptive widget crop, pan, and zoom). No external scripts, styles or fonts,
// and no stored credentials: the one-time token stays in this page's URL path and is spent by
// the socket upgrade below. Styling carries Graft's own design tokens by name and value.

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Token values are kept in step with approvals-html.ts.
const STYLE = `
:root{color-scheme:dark;
--graft-font:Geist,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",sans-serif;
--graft-font-body:13.5px/1.5 var(--graft-font);
--graft-s-1:4px;--graft-s-2:8px;--graft-s-3:12px;--graft-s-4:16px;
--graft-fs-sm:12px;--graft-fs-lg:16px;
--graft-r-sm:8px;--graft-r-lg:14px;
--graft-shell:#141414;--graft-canvas:var(--graft-shell);
--graft-surface:#171717;--graft-surface-raised:#1f1f1f;
--graft-text:#f2f2f2;--graft-muted:#9b9b9b;--graft-faint:#8f8f8f;
--graft-line:rgb(255 255 255 / 7%);
--graft-accent:#f2f2f2;--graft-accent-ink:var(--graft-shell);
--graft-r-full:999px;
--graft-elev-2:0 1px 0 rgb(255 255 255 / 5%) inset,0 8px 24px rgb(0 0 0 / 35%);
--ink-glass-blur:saturate(140%) blur(18px);
--graft-focus-ring:0 0 0 2px var(--graft-bg-0,#141414),0 0 0 4px color-mix(in srgb,var(--graft-accent) 70%,transparent)}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;overflow:hidden;background:var(--graft-canvas);color:var(--graft-text);font:var(--graft-font-body)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
#screen{position:fixed;inset:0;width:100vw;height:100vh;display:block;object-fit:contain;background:var(--graft-surface-raised);touch-action:none;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;transform-origin:0 0}
#otp-bridge{position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;pointer-events:none;background:transparent;color:transparent;caret-color:transparent}
.pill{position:fixed;right:var(--graft-s-4);bottom:var(--graft-s-4);z-index:2;display:flex;align-items:center;gap:var(--graft-s-2);padding:var(--graft-s-1);max-width:calc(100vw - 24px);border:1px solid var(--graft-line);border-radius:var(--graft-r-full);background:color-mix(in srgb,var(--graft-surface-raised) 72%,transparent);backdrop-filter:var(--ink-glass-blur);-webkit-backdrop-filter:var(--ink-glass-blur);box-shadow:var(--graft-elev-2)}
#pill-toggle{display:grid;place-items:center;width:28px;height:28px;flex:none;padding:0;border:0;border-radius:var(--graft-r-full);background:transparent;cursor:pointer}
#pill-toggle:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
.dot{width:8px;height:8px;border-radius:var(--graft-r-full);background:var(--graft-muted)}
.dot.live{background:var(--graft-accent)}
.dot.needs{background:var(--graft-accent)}
#pill-body{display:flex;align-items:center;gap:var(--graft-s-2);flex-wrap:wrap}
.pill[data-collapsed="true"] #pill-body{display:none}
#status{color:var(--graft-muted);font-size:var(--graft-fs-sm);white-space:nowrap}
.pill-btn{background:transparent;color:var(--graft-text);border:1px solid var(--graft-line);border-radius:var(--graft-r-full);padding:var(--graft-s-1) var(--graft-s-3);font:inherit;font-size:var(--graft-fs-sm);font-weight:500;cursor:pointer;white-space:nowrap}
.pill-btn:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
.pill-btn[hidden]{display:none}
#done,#handback{background:var(--graft-accent);color:var(--graft-accent-ink);border:0;border-radius:var(--graft-r-full);padding:var(--graft-s-1) var(--graft-s-3);font:inherit;font-size:var(--graft-fs-sm);font-weight:600;cursor:pointer;white-space:nowrap}
#done:focus-visible,#handback:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
#handback{background:transparent;color:var(--graft-text);border:1px solid var(--graft-line);font-weight:500}
@media (pointer:coarse){.pill-btn,#done,#handback,#pill-toggle{min-height:36px}}
@media (max-width:480px){.pill{right:var(--graft-s-3);bottom:var(--graft-s-3);border-radius:var(--graft-r-lg)}}
`;

const SCRIPT = `
const img = document.getElementById("screen");
const status = document.getElementById("status");
const dot = document.getElementById("dot");
const expandBtn = document.getElementById("expand-toggle");
const keypadBtn = document.getElementById("keypad-toggle");
const otpBridge = document.getElementById("otp-bridge");
const doneBtn = document.getElementById("done");
const handbackBtn = document.getElementById("handback");
const revokeBtn = document.getElementById("revoke");
const scheme = location.protocol === "https:" ? "wss:" : "ws:";
let socket = null;
let retryTimer = null;
let ended = false;
let pendingAction = null;
let clientSeq = 0;
let lastRevision = 0;
let focusCrop = null;
let expanded = false;
let zoom = 1;
let panX = 0.5;
let panY = 0.5;
let frameCssW = 0;
let frameCssH = 0;
let inputScope = "page";
let autoCloseMs = 0;
const send = (body) => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(body));
    return true;
  }
  return false;
};
function setActionsDisabled(disabled) {
  doneBtn.disabled = disabled;
  handbackBtn.disabled = disabled;
  revokeBtn.disabled = disabled;
}
function isFreshRevision(msg) {
  if (typeof msg.revision !== "number") return true;
  if (msg.revision < lastRevision) return false;
  lastRevision = msg.revision;
  return true;
}
function flushPendingAction() {
  if (!pendingAction || ended) return;
  clientSeq += 1;
  send({ type: pendingAction, seq: clientSeq });
}
function showStatus(text, tone) {
  status.textContent = text;
  status.className = tone === "needs" ? "needs" : "";
  dot.className = "dot" + (tone ? " " + tone : "");
}
function viewMeta() {
  return { expanded, zoom, panX, panY };
}
function applyCropTransform() {
  if (!focusCrop || expanded || !img.naturalWidth || !img.naturalHeight) {
    img.style.transform = "";
    img.style.clipPath = "";
    return;
  }
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const cssW = frameCssW || img.naturalWidth;
  const cssH = frameCssH || img.naturalHeight;
  const cx = focusCrop.x / cssW;
  const cy = focusCrop.y / cssH;
  const cw = Math.max(0.01, focusCrop.width / cssW);
  const ch = Math.max(0.01, focusCrop.height / cssH);
  const baseScale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
  const drawnW = img.naturalWidth * baseScale;
  const drawnH = img.naturalHeight * baseScale;
  const drawnLeft = (rect.width - drawnW) / 2;
  const drawnTop = (rect.height - drawnH) / 2;
  const cropW = drawnW * cw;
  const cropH = drawnH * ch;
  const targetScale = Math.min(rect.width / cropW, rect.height / cropH) * zoom;
  const cropLeft = drawnLeft + drawnW * cx;
  const cropTop = drawnTop + drawnH * cy;
  const visW = cropW / zoom;
  const visH = cropH / zoom;
  const panOriginX = cropLeft + panX * (cropW - visW);
  const panOriginY = cropTop + panY * (cropH - visH);
  const tx = (rect.width - visW * targetScale) / 2 - panOriginX * targetScale;
  const ty = (rect.height - visH * targetScale) / 2 - panOriginY * targetScale;
  const topPct = (cy * 100).toFixed(3);
  const leftPct = (cx * 100).toFixed(3);
  const rightPct = ((1 - cx - cw) * 100).toFixed(3);
  const bottomPct = ((1 - cy - ch) * 100).toFixed(3);
  img.style.clipPath = "inset(" + topPct + "% " + rightPct + "% " + bottomPct + "% " + leftPct + "%)";
  img.style.transform = "translate(" + tx.toFixed(1) + "px," + ty.toFixed(1) + "px) scale(" + targetScale.toFixed(4) + ")";
}
function showDoneCountdown(ms) {
  const seconds = Math.max(0, Math.round((ms || 0) / 1000));
  if (!seconds) {
    showStatus("Done - agent will re-verify", "");
    return;
  }
  let left = seconds;
  showStatus("Done - closing in " + left + "s", "");
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(timer);
      showStatus("Done - agent will re-verify", "");
      try { window.close(); } catch { /* browsers may ignore close */ }
    } else {
      showStatus("Done - closing in " + left + "s", "");
    }
  }, 1000);
}
function applyFocus(msg) {
  if (msg.crop && msg.crop.width > 0 && msg.crop.height > 0) {
    focusCrop = msg.crop;
    expanded = false;
    expandBtn.hidden = false;
    expandBtn.textContent = "Expand to full page";
    expandBtn.setAttribute("aria-pressed", "false");
  }
  if (msg.inputScope) inputScope = msg.inputScope;
  if (typeof msg.autoCloseMs === "number") autoCloseMs = msg.autoCloseMs;
  if (msg.inputMode === "numeric") {
    otpBridge.setAttribute("inputmode", "numeric");
    otpBridge.setAttribute("autocomplete", "one-time-code");
    keypadBtn.hidden = false;
    try { otpBridge.focus({ preventScroll: true }); } catch { /* best effort */ }
  } else {
    keypadBtn.hidden = true;
  }
  applyCropTransform();
}
function connect() {
  if (ended) return;
  const current = new WebSocket(scheme + "//" + location.host + location.pathname);
  socket = current;
  current.addEventListener("open", () => {
    showStatus(pendingAction ? "Confirming..." : "Live", pendingAction ? "needs" : "live");
    if (pendingAction) flushPendingAction();
  });
  current.addEventListener("close", (event) => {
    if (socket === current) socket = null;
    if (ended || (event && event.reason === "handed-back")) {
      ended = true;
      setActionsDisabled(true);
      if (!status.textContent.startsWith("Done") && !status.textContent.startsWith("Revoked") && !status.textContent.startsWith("Cancelled")) showStatus("Ended", "");
      return;
    }
    showStatus("Reconnecting", "needs");
    if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; connect(); }, 500);
  });
  current.addEventListener("message", (event) => {
    let msg; try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "frame") {
      if (msg.metadata && msg.metadata.deviceWidth && msg.metadata.deviceHeight) {
        const dsf = msg.metadata.deviceScaleFactor || 1;
        frameCssW = msg.metadata.deviceWidth / dsf;
        frameCssH = msg.metadata.deviceHeight / dsf;
      }
      img.src = "data:image/" + (msg.format || "jpeg") + ";base64," + msg.data;
      if (!pendingAction) showStatus("Live", "live");
      applyCropTransform();
    } else if (msg.type === "focus") {
      if (!isFreshRevision(msg)) return;
      applyFocus(msg);
    } else if (msg.type === "done-ack") {
      ended = true;
      pendingAction = null;
      setActionsDisabled(true);
      showDoneCountdown(msg.autoCloseMs || autoCloseMs);
    } else if (msg.type === "revoke-ack") {
      ended = true;
      pendingAction = null;
      setActionsDisabled(true);
      showStatus("Revoked - re-verify required", "needs");
    } else if (msg.type === "cancel-ack") {
      ended = true;
      pendingAction = null;
      setActionsDisabled(true);
      showStatus("Cancelled - re-verify required", "needs");
    } else if (msg.type === "state") {
      if (!isFreshRevision(msg)) return;
      if (typeof msg.lastClientSeq === "number" && Number.isFinite(msg.lastClientSeq)) clientSeq = Math.max(clientSeq, msg.lastClientSeq);
      if (msg.state === "browser-disconnected") showStatus("Reconnecting", "needs");
      else if (!pendingAction) showStatus("Live", "live");
    } else if (msg.type === "error") {
      pendingAction = null;
      if (!ended) setActionsDisabled(false);
      showStatus("Refused: " + msg.message, "needs");
    }
  });
}
img.addEventListener("load", applyCropTransform);
addEventListener("resize", applyCropTransform);
connect();
expandBtn.addEventListener("click", () => {
  expanded = !expanded;
  zoom = 1;
  panX = 0.5;
  panY = 0.5;
  expandBtn.textContent = expanded ? "Focus widget" : "Expand to full page";
  expandBtn.setAttribute("aria-pressed", String(expanded));
  applyCropTransform();
});
keypadBtn.addEventListener("click", () => {
  otpBridge.setAttribute("inputmode", "numeric");
  otpBridge.setAttribute("autocomplete", "one-time-code");
  try { otpBridge.focus({ preventScroll: true }); } catch { /* best effort */ }
});
otpBridge.addEventListener("input", () => {
  const val = otpBridge.value;
  otpBridge.value = "";
  if (val) send({ type: "paste", text: val });
});
doneBtn.addEventListener("click", () => {
  if (ended || pendingAction) return;
  pendingAction = "done";
  setActionsDisabled(true);
  showStatus("Confirming Done...", "needs");
  if (!send({ type: "done", seq: ++clientSeq })) showStatus("Reconnecting to confirm Done...", "needs");
});
handbackBtn.addEventListener("click", () => {
  if (ended || pendingAction) return;
  pendingAction = "handback";
  setActionsDisabled(true);
  showStatus("Verifying handback...", "needs");
  if (!send({ type: "handback", seq: ++clientSeq })) showStatus("Reconnecting to verify handback...", "needs");
});
revokeBtn.addEventListener("click", () => {
  if (ended || pendingAction === "revoke") return;
  pendingAction = "revoke";
  setActionsDisabled(true);
  showStatus("Revoking...", "needs");
  send({ type: "revoke", seq: ++clientSeq });
  try {
    fetch(location.pathname.replace(/\\/+$/, "") + "/revoke", { method: "POST", credentials: "same-origin" })
      .then((res) => {
        if (res.ok || res.status === 404) {
          ended = true;
          pendingAction = null;
          showStatus("Revoked - re-verify required", "needs");
        }
      })
      .catch(() => { /* retry on reconnect */ });
  } catch { /* best effort */ }
});
const pill = document.getElementById("pill");
const pillToggle = document.getElementById("pill-toggle");
pillToggle.addEventListener("click", () => {
  const collapsed = pill.dataset.collapsed !== "true";
  pill.dataset.collapsed = String(collapsed);
  pillToggle.setAttribute("aria-expanded", String(!collapsed));
});
// The cast is letterboxed (object-fit: contain, never cropped), so the image element's box is
// the viewport, not the picture. Coordinates map through the painted picture rect inside it:
// bars excluded and clamped at the edge. When a live widget crop is active and not expanded,
// coordinates map through the exact transformed crop rect and carry view metadata so the
// server reproduces the identical CSS pixel.
function paintedRect() {
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height || !img.naturalWidth || !img.naturalHeight) return null;
  if (!focusCrop || expanded) {
    const scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    const width = img.naturalWidth * scale;
    const height = img.naturalHeight * scale;
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
  }
  const vw = window.innerWidth || rect.width;
  const vh = window.innerHeight || rect.height;
  const cssW = frameCssW || img.naturalWidth;
  const cssH = frameCssH || img.naturalHeight;
  const cw = Math.max(0.01, focusCrop.width / cssW);
  const ch = Math.max(0.01, focusCrop.height / cssH);
  const baseScale = Math.min(vw / img.naturalWidth, vh / img.naturalHeight);
  const cropW = img.naturalWidth * baseScale * cw;
  const cropH = img.naturalHeight * baseScale * ch;
  const targetScale = Math.min(vw / cropW, vh / cropH) * zoom;
  const visW = (cropW / zoom) * targetScale;
  const visH = (cropH / zoom) * targetScale;
  return { left: (vw - visW) / 2, top: (vh - visH) / 2, width: visW, height: visH };
}
function fractionFrom(clientX, clientY) {
  const rect = paintedRect();
  if (!rect) return null;
  return {
    fx: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
    fy: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
  };
}
function fraction(event) { return fractionFrom(event.clientX, event.clientY); }
function buttonOf(e) { return e.button === 2 ? "right" : e.button === 1 ? "middle" : "left"; }
img.addEventListener("dragstart", (e) => e.preventDefault());
img.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  try { img.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
  const p = fraction(e); if (p) send({ type: "mouse", action: "down", ...p, view: viewMeta(), button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
});
let moveTimer = null;
let pendingMove = null;
function flushMove() {
  moveTimer = null;
  if (!pendingMove) return;
  const body = pendingMove;
  pendingMove = null;
  send(body);
}
img.addEventListener("pointermove", (e) => {
  const p = fraction(e);
  if (!p) return;
  pendingMove = { type: "mouse", action: "move", ...p, view: viewMeta(), buttons: e.buttons || 0 };
  if (!moveTimer) moveTimer = setTimeout(flushMove, 33);
});
function pointerEnd(e) {
  if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
  pendingMove = null;
  try { img.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  const p = fraction(e); if (p) send({ type: "mouse", action: "up", ...p, view: viewMeta(), button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
}
img.addEventListener("pointerup", pointerEnd);
img.addEventListener("pointercancel", pointerEnd);
img.addEventListener("contextmenu", (e) => e.preventDefault());
img.addEventListener("wheel", (e) => { e.preventDefault(); const p = fraction(e); if (p) send({ type: "mouse", action: "wheel", ...p, view: viewMeta(), deltaX: e.deltaX, deltaY: e.deltaY }); }, { passive: false });
function touchPoints(list) {
  return Array.from(list).flatMap((t) => {
    const p = fractionFrom(t.clientX, t.clientY);
    return p ? [{ ...p, id: t.identifier }] : [];
  });
}
img.addEventListener("touchstart", (e) => { e.preventDefault(); send({ type: "touch", action: "start", view: viewMeta(), points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchmove", (e) => { e.preventDefault(); send({ type: "touch", action: "move", view: viewMeta(), points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchend", (e) => { e.preventDefault(); send({ type: "touch", action: "end", view: viewMeta(), points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchcancel", (e) => { e.preventDefault(); send({ type: "touch", action: "cancel", view: viewMeta(), points: touchPoints(e.changedTouches) }); }, { passive: false });
function modifierBits(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}
function isPasteChord(e) {
  return (e.metaKey || e.ctrlKey) && typeof e.key === "string" && e.key.toLowerCase() === "v";
}
addEventListener("keydown", (e) => {
  if (e.target !== document.body && e.target !== img && e.target !== otpBridge) return;
  if (isPasteChord(e)) return;
  if (e.target === otpBridge && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
  e.preventDefault();
  const body = { type: "key", action: "down", key: e.key, code: e.code };
  const modifiers = modifierBits(e);
  if (modifiers) body.modifiers = modifiers;
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) body.text = e.key;
  send(body);
});
addEventListener("keyup", (e) => {
  if (e.target !== document.body && e.target !== img && e.target !== otpBridge) return;
  if (isPasteChord(e)) return;
  if (e.target === otpBridge && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
  const body = { type: "key", action: "up", key: e.key, code: e.code };
  const modifiers = modifierBits(e);
  if (modifiers) body.modifiers = modifiers;
  send(body);
});
addEventListener("paste", (e) => {
  if (e.target !== document.body && e.target !== img && e.target !== document && e.target !== otpBridge) return;
  const text = e.clipboardData ? e.clipboardData.getData("text") : "";
  if (text) send({ type: "paste", text });
});
`;

export function tabHandoffHtml(title: string): string {
  const safe = escapeHtml(title || "Shared tab");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safe}</title><style>${STYLE}</style></head>
<body><img id="screen" alt="The shared tab, live" draggable="false">
<input id="otp-bridge" type="text" inputmode="numeric" autocomplete="one-time-code" aria-label="One-time code keypad" tabindex="-1">
<h1 class="sr-only">${safe}</h1>
<div id="pill" class="pill">
<button id="pill-toggle" type="button" aria-expanded="true" aria-controls="pill-body" aria-label="Toggle hand-off controls"><span id="dot" class="dot" aria-hidden="true"></span></button>
<div id="pill-body"><span id="status" role="status" aria-live="polite">Connecting</span>
<button id="expand-toggle" class="pill-btn" type="button" aria-pressed="false" hidden>Expand to full page</button>
<button id="keypad-toggle" class="pill-btn" type="button" hidden>Keypad</button>
<button id="done" type="button">Done</button>
<button id="handback" type="button">Hand Back</button>
<button id="revoke" class="pill-btn" type="button">Revoke</button></div>
</div>
<script>${SCRIPT}</script></body></html>`;
}
const STATUS_STYLE = `
${STYLE}
body{overflow:auto;display:grid;place-items:center;padding:var(--graft-s-4)}
main{width:min(520px,100%);padding:28px;border:1px solid var(--graft-line);border-radius:var(--graft-r-lg);background:var(--graft-surface);box-shadow:var(--graft-elev-2)}
h1{margin:0 0 var(--graft-s-3);font-size:20px;line-height:1.25;font-weight:600}
p{margin:0;color:var(--graft-muted);font-size:14px;line-height:1.6}
.brand{margin:0 0 var(--graft-s-3);color:var(--graft-faint);font-size:var(--graft-fs-sm);letter-spacing:.02em}
`;

/** A clean, accessible status page for an expired/spent link or a refused page request. */
export function tabHandoffStatusHtml(input: {
  title: string;
  heading: string;
  message: string;
}): string {
  const title = escapeHtml(input.title);
  const heading = escapeHtml(input.heading);
  const message = escapeHtml(input.message);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title><style>${STATUS_STYLE}</style></head>
<body><main><p class="brand">Graft hand-off</p><h1>${heading}</h1><p>${message}</p></main></body></html>`;
}
