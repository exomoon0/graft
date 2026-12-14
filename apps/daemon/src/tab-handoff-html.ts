// The hand-off viewer page: one frame image, pointer/touch/keyboard capture, a status line
// and the Hand Back button. No external scripts, styles or fonts, and no stored credentials:
// the one-time token stays in this page's URL path and is spent by the socket upgrade below.
// Styling carries Graft's own design tokens by name and value from packages/ui/src/tokens.css
// (the final material block: type, spacing, radii, neutrals, accent and needs-you colours),
// so the page reads as a Graft surface; the daemon boundary rules keep it from importing the
// UI package, which is why the same custom properties are spelled out here instead.

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Token values mirror packages/ui/src/tokens.css; keep them in step with that file.
const STYLE = `
:root{color-scheme:dark;
--graft-font:Geist,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",sans-serif;
--graft-font-body:13.5px/1.5 var(--graft-font);
--graft-s-2:8px;--graft-s-3:12px;--graft-s-4:16px;
--graft-fs-sm:12px;--graft-fs-lg:16px;
--graft-r-sm:8px;--graft-r-lg:14px;
--graft-shell:#141414;--graft-canvas:var(--graft-shell);
--graft-surface:#171717;--graft-surface-raised:#1f1f1f;
--graft-text:#f2f2f2;--graft-muted:#9b9b9b;--graft-faint:#8f8f8f;
--graft-line:rgb(255 255 255 / 7%);
--graft-accent:#f2f2f2;--graft-accent-ink:var(--graft-shell);
--graft-needs:#f5a623;
--graft-focus-ring:0 0 0 2px var(--graft-bg-0,#141414),0 0 0 4px color-mix(in srgb,var(--graft-accent) 70%,transparent)}
*{box-sizing:border-box}
body{margin:0;background:var(--graft-canvas);color:var(--graft-text);font:var(--graft-font-body)}
header{display:flex;flex-wrap:wrap;gap:var(--graft-s-3);align-items:center;padding:var(--graft-s-3) var(--graft-s-4);border-bottom:1px solid var(--graft-line)}
h1{font-size:var(--graft-fs-lg);font-weight:600;margin:0;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#status{color:var(--graft-muted);font-size:var(--graft-fs-sm)}
#status.needs{color:var(--graft-needs)}
#handback{background:var(--graft-accent);color:var(--graft-accent-ink);border:0;border-radius:var(--graft-r-sm);padding:var(--graft-s-2) var(--graft-s-4);font:inherit;font-weight:600;cursor:pointer}
#handback:focus-visible{box-shadow:var(--graft-focus-ring);outline:none}
main{padding:var(--graft-s-3)}
.screen{width:100%;height:auto;display:block;background:var(--graft-surface-raised);border:1px solid var(--graft-line);border-radius:var(--graft-r-lg);padding:var(--graft-s-2);touch-action:none;user-select:none;-webkit-user-select:none}
`;

const SCRIPT = `
const img = document.getElementById("screen");
const status = document.getElementById("status");
const scheme = location.protocol === "https:" ? "wss:" : "ws:";
const socket = new WebSocket(scheme + "//" + location.host + location.pathname);
const send = (body) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body)); };
function showStatus(text, needs) { status.textContent = text; status.className = needs ? "needs" : ""; }
socket.addEventListener("open", () => showStatus("connected — the agent is paused on this tab", false));
socket.addEventListener("close", () => showStatus("session ended; the agent has this tab again", false));
socket.addEventListener("message", (event) => {
  let msg; try { msg = JSON.parse(event.data); } catch { return; }
  if (msg.type === "frame") {
    img.src = "data:image/" + (msg.format || "jpeg") + ";base64," + msg.data;
    showStatus("connected — the agent is paused on this tab", false);
  } else if (msg.type === "state") {
    if (msg.state === "browser-disconnected") showStatus("waiting for the browser to reconnect", true);
    else showStatus("connected — the agent is paused on this tab", false);
  } else if (msg.type === "error") {
    showStatus("input refused: " + msg.message, true);
  }
});
document.getElementById("handback").addEventListener("click", () => send({ type: "handback" }));
function fraction(event) {
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    fx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    fy: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}
img.addEventListener("pointerdown", (e) => { const p = fraction(e); if (p) send({ type: "mouse", action: "down", ...p, button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" }); });
img.addEventListener("pointermove", (e) => { if (e.buttons) { const p = fraction(e); if (p) send({ type: "mouse", action: "move", ...p }); } });
img.addEventListener("pointerup", (e) => { const p = fraction(e); if (p) send({ type: "mouse", action: "up", ...p, button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" }); });
img.addEventListener("contextmenu", (e) => e.preventDefault());
img.addEventListener("wheel", (e) => { e.preventDefault(); const p = fraction(e); if (p) send({ type: "mouse", action: "wheel", ...p, deltaX: e.deltaX, deltaY: e.deltaY }); }, { passive: false });
function touchPoints(list) {
  return Array.from(list).map((t) => {
    const rect = img.getBoundingClientRect();
    return { fx: Math.min(1, Math.max(0, (t.clientX - rect.left) / rect.width)), fy: Math.min(1, Math.max(0, (t.clientY - rect.top) / rect.height)), id: t.identifier };
  });
}
img.addEventListener("touchstart", (e) => { e.preventDefault(); send({ type: "touch", action: "start", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchmove", (e) => { e.preventDefault(); send({ type: "touch", action: "move", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchend", (e) => { e.preventDefault(); send({ type: "touch", action: "end", points: touchPoints(e.changedTouches) }); }, { passive: false });
img.addEventListener("touchcancel", (e) => { e.preventDefault(); send({ type: "touch", action: "cancel", points: touchPoints(e.changedTouches) }); }, { passive: false });
addEventListener("keydown", (e) => {
  if (e.target !== document.body && e.target !== img) return;
  e.preventDefault();
  const body = { type: "key", action: "down", key: e.key, code: e.code };
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) body.text = e.key;
  send(body);
});
addEventListener("keyup", (e) => {
  if (e.target !== document.body && e.target !== img) return;
  send({ type: "key", action: "up", key: e.key, code: e.code });
});
`;

export function tabHandoffHtml(title: string): string {
  const safe = escapeHtml(title || "Shared tab");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safe}</title><style>${STYLE}</style></head>
<body><header><h1>${safe}</h1><span id="status">connecting…</span>
<button id="handback" type="button">Hand Back</button></header>
<main><img id="screen" class="screen" alt="The shared tab, live"></main>
<script>${SCRIPT}</script></body></html>`;
}
