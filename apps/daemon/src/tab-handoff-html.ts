// The hand-off viewer page: the live cast fills the whole tab edge-to-edge, with one small
// floating pill (connection dot, status word, Hand Back) that collapses to just the dot.
// Pointer/touch/keyboard capture maps clicks through the painted image rect (see below).
// No external scripts, styles or fonts, and no stored credentials:
// the one-time token stays in this page's URL path and is spent by the socket upgrade below.
// Styling carries Graft's own design tokens by name and value
// (the final material block: type, spacing, radii, neutrals and accent),
// so the page reads as a Graft surface; the daemon boundary rules keep it from importing the
// UI package, which is why the same custom properties are spelled out here instead. A waiting
// or refused state wears the live state's colours; only its words say so.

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
#screen{position:fixed;inset:0;width:100vw;height:100vh;display:block;object-fit:contain;background:var(--graft-surface-raised);touch-action:none;user-select:none;-webkit-user-select:none;-webkit-user-drag:none}
.pill{position:fixed;right:var(--graft-s-4);bottom:var(--graft-s-4);z-index:2;display:flex;align-items:center;gap:var(--graft-s-2);padding:var(--graft-s-1);border:1px solid var(--graft-line);border-radius:var(--graft-r-full);background:color-mix(in srgb,var(--graft-surface-raised) 72%,transparent);backdrop-filter:var(--ink-glass-blur);-webkit-backdrop-filter:var(--ink-glass-blur);box-shadow:var(--graft-elev-2)}
#pill-toggle{display:grid;place-items:center;width:28px;height:28px;flex:none;padding:0;border:0;border-radius:var(--graft-r-full);background:transparent;cursor:pointer}
#pill-toggle:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
.dot{width:8px;height:8px;border-radius:var(--graft-r-full);background:var(--graft-muted)}
.dot.live{background:var(--graft-accent)}
.dot.needs{background:var(--graft-accent)}
#pill-body{display:flex;align-items:center;gap:var(--graft-s-2)}
.pill[data-collapsed="true"] #pill-body{display:none}
#status{color:var(--graft-muted);font-size:var(--graft-fs-sm);white-space:nowrap}
#handback{background:var(--graft-accent);color:var(--graft-accent-ink);border:0;border-radius:var(--graft-r-full);padding:var(--graft-s-1) var(--graft-s-3);font:inherit;font-size:var(--graft-fs-sm);font-weight:600;cursor:pointer;white-space:nowrap}
#handback:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
@media (max-width:480px){.pill{right:var(--graft-s-3);bottom:var(--graft-s-3)}}
`;

const SCRIPT = `
const img = document.getElementById("screen");
const status = document.getElementById("status");
const dot = document.getElementById("dot");
const scheme = location.protocol === "https:" ? "wss:" : "ws:";
let socket = null;
let retryTimer = null;
let ended = false;
const send = (body) => { if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body)); };
function showStatus(text, tone) {
  status.textContent = text;
  status.className = tone === "needs" ? "needs" : "";
  dot.className = "dot" + (tone ? " " + tone : "");
}
function connect() {
  if (ended) return;
  const current = new WebSocket(scheme + "//" + location.host + location.pathname);
  socket = current;
  current.addEventListener("open", () => showStatus("Live", "live"));
  current.addEventListener("close", (event) => {
    if (socket === current) socket = null;
    if (ended || (event && event.reason === "handed-back")) { showStatus("Ended", ""); return; }
    showStatus("Reconnecting", "needs");
    if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; connect(); }, 500);
  });
  current.addEventListener("message", (event) => {
    let msg; try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "frame") {
      img.src = "data:image/" + (msg.format || "jpeg") + ";base64," + msg.data;
      showStatus("Live", "live");
    } else if (msg.type === "state") {
      if (msg.state === "browser-disconnected") showStatus("Reconnecting", "needs");
      else showStatus("Live", "live");
    } else if (msg.type === "error") {
      showStatus("Refused: " + msg.message, "needs");
    }
  });
}
connect();
document.getElementById("handback").addEventListener("click", () => { ended = true; send({ type: "handback" }); });
const pill = document.getElementById("pill");
const pillToggle = document.getElementById("pill-toggle");
pillToggle.addEventListener("click", () => {
  const collapsed = pill.dataset.collapsed !== "true";
  pill.dataset.collapsed = String(collapsed);
  pillToggle.setAttribute("aria-expanded", String(!collapsed));
});
// The cast is letterboxed (object-fit: contain, never cropped), so the image element's box is
// the viewport, not the picture. Coordinates map through the painted picture rect inside it:
// the same fractions the old sized-to-fit layout produced, with clicks in the bars clamped
// to the picture edge. No frame yet (natural size 0) means no coordinate space, so no input.
function paintedRect() {
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height || !img.naturalWidth || !img.naturalHeight) return null;
  const scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
  const width = img.naturalWidth * scale;
  const height = img.naturalHeight * scale;
  return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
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
// Never let the browser drag the cast itself: a native image drag steals the gesture from
// the slider the person meant to drag. Capture the pointer on press, so a release outside
// the image still reaches us as pointerup and the remote button is never left held down.
img.addEventListener("dragstart", (e) => e.preventDefault());
img.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  try { img.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
  const p = fraction(e); if (p) send({ type: "mouse", action: "down", ...p, button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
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
// Pointermove fires at display rate (~120/s): every one is a DevTools round-trip with its
// own reply waiter, so a slider drag floods the browser socket until the browser drops and
// the viewer reads "Reconnecting". Coalesce to ~30Hz, keeping only the latest position.
img.addEventListener("pointermove", (e) => {
  const p = fraction(e);
  if (!p) return;
  pendingMove = { type: "mouse", action: "move", ...p, buttons: e.buttons || 0 };
  if (!moveTimer) moveTimer = setTimeout(flushMove, 33);
});
function pointerEnd(e) {
  if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
  pendingMove = null;
  try { img.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  const p = fraction(e); if (p) send({ type: "mouse", action: "up", ...p, button: buttonOf(e), clickCount: e.detail === 2 ? 2 : 1 });
}
img.addEventListener("pointerup", pointerEnd);
img.addEventListener("pointercancel", pointerEnd);
img.addEventListener("contextmenu", (e) => e.preventDefault());
img.addEventListener("wheel", (e) => { e.preventDefault(); const p = fraction(e); if (p) send({ type: "mouse", action: "wheel", ...p, deltaX: e.deltaX, deltaY: e.deltaY }); }, { passive: false });
function touchPoints(list) {
  return Array.from(list).flatMap((t) => {
    const p = fractionFrom(t.clientX, t.clientY);
    return p ? [{ ...p, id: t.identifier }] : [];
  });
}
img.addEventListener("touchstart", (e) => { e.preventDefault(); send({ type: "touch", action: "start", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchmove", (e) => { e.preventDefault(); send({ type: "touch", action: "move", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchend", (e) => { e.preventDefault(); send({ type: "touch", action: "end", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchcancel", (e) => { e.preventDefault(); send({ type: "touch", action: "cancel", points: touchPoints(e.changedTouches) }); }, { passive: false });
// Modifier state rides every key message as the DevTools bit field
// (Alt=1, Ctrl=2, Meta/Command=4, Shift=8), or a bare Meta/Ctrl+V reaching the
// remote tab inserts nothing. The paste chord is the one exception: it is not
// forwarded as a key at all (and its keydown is not prevented, which would
// suppress the paste event) because the paste event below carries the actual
// clipboard text to the daemon, which inserts it with Input.insertText. That
// path is OS-independent (Mac viewer -> Linux tab, phone -> Mac, Mac -> Mac)
// and never sends the same gesture twice. The pasted text is never logged.
function modifierBits(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}
function isPasteChord(e) {
  return (e.metaKey || e.ctrlKey) && typeof e.key === "string" && e.key.toLowerCase() === "v";
}
addEventListener("keydown", (e) => {
  if (e.target !== document.body && e.target !== img) return;
  if (isPasteChord(e)) return;
  e.preventDefault();
  const body = { type: "key", action: "down", key: e.key, code: e.code };
  const modifiers = modifierBits(e);
  if (modifiers) body.modifiers = modifiers;
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) body.text = e.key;
  send(body);
});
addEventListener("keyup", (e) => {
  if (e.target !== document.body && e.target !== img) return;
  if (isPasteChord(e)) return;
  const body = { type: "key", action: "up", key: e.key, code: e.code };
  const modifiers = modifierBits(e);
  if (modifiers) body.modifiers = modifiers;
  send(body);
});
addEventListener("paste", (e) => {
  if (e.target !== document.body && e.target !== img && e.target !== document) return;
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
<h1 class="sr-only">${safe}</h1>
<div id="pill" class="pill">
<button id="pill-toggle" type="button" aria-expanded="true" aria-controls="pill-body" aria-label="Toggle hand-off controls"><span id="dot" class="dot" aria-hidden="true"></span></button>
<div id="pill-body"><span id="status" role="status" aria-live="polite">Connecting</span>
<button id="handback" type="button">Hand Back</button></div>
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
