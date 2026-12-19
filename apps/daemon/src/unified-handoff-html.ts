// The unified auth hand-off card: one page, one card, two clear choices. Styling carries the
// same inline Graft tokens as the existing approvals and hand-off pages (the daemon boundary
// rules keep this page from importing the UI package). No external scripts, styles or fonts,
// and no secrets: the single-use link token stays in the URL path and is spent by the first
// choice POST.
import type { UnifiedHandoffCardState } from "./unified-handoff-types.js";

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const TOKENS = `
:root{
--graft-s-1:4px;--graft-s-2:8px;--graft-s-3:12px;--graft-s-4:16px;--graft-s-6:24px;
--graft-font:Geist,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",sans-serif;
--graft-font-body:13.5px/1.5 var(--graft-font);
--graft-r-sm:8px;--graft-r-lg:14px;--graft-r-full:999px;
--graft-shell:#141414;--graft-surface:#171717;--graft-surface-raised:#1f1f1f;
--graft-line:rgb(255 255 255 / 7%);
--graft-text:#f2f2f2;--graft-muted:#9b9b9b;--graft-faint:#8f8f8f;
--graft-needs:#f5a623;--graft-error:#c98b7e;
--graft-focus-ring:0 0 0 2px var(--graft-shell),0 0 0 4px color-mix(in srgb,var(--graft-needs) 70%,transparent);
color-scheme:dark;
}`;

const STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:var(--graft-s-4);background:var(--graft-shell);color:var(--graft-text);font:var(--graft-font-body)}
main{width:min(520px,100%);padding:28px;border:1px solid var(--graft-line);border-radius:var(--graft-r-lg);background:var(--graft-surface);box-shadow:0 1px 0 rgb(255 255 255 / 5%) inset,0 8px 24px rgb(0 0 0 / 35%)}
.brand{margin:0 0 var(--graft-s-3);color:var(--graft-faint);font-size:12px;letter-spacing:.02em}
h1{margin:0 0 var(--graft-s-2);font-size:20px;line-height:1.25;font-weight:600;overflow-wrap:anywhere}
.account{margin:0 0 var(--graft-s-3);color:var(--graft-muted);font-size:13px;overflow-wrap:anywhere}
.message{margin:0 0 var(--graft-s-4);color:var(--graft-text);font-size:14px;line-height:1.6;overflow-wrap:anywhere}
.warn{margin:0 0 var(--graft-s-3);padding:var(--graft-s-2) var(--graft-s-3);border:1px solid color-mix(in srgb,var(--graft-needs) 45%,transparent);border-radius:var(--graft-r-sm);background:color-mix(in srgb,var(--graft-needs) 14%,transparent);color:var(--graft-needs);font-size:13px;overflow-wrap:anywhere}
.status{margin:0 0 var(--graft-s-3);color:var(--graft-muted);font-size:13px;overflow-wrap:anywhere}
.status.err{color:var(--graft-error)}
.actions{display:grid;gap:var(--graft-s-2)}
button{width:100%;min-height:40px;padding:0 var(--graft-s-4);border:1px solid var(--graft-line);border-radius:var(--graft-r-sm);background:transparent;color:var(--graft-text);font:inherit;font-weight:600;cursor:pointer;text-align:left;overflow-wrap:anywhere}
button.primary{color:var(--graft-needs);background:color-mix(in srgb,var(--graft-needs) 16%,transparent);border-color:color-mix(in srgb,var(--graft-needs) 45%,transparent)}
button:hover:not(:disabled){border-color:rgb(255 255 255 / 20%)}
button:disabled{opacity:.5;cursor:default}
button:focus-visible{outline:none;box-shadow:var(--graft-focus-ring)}
.note{margin:var(--graft-s-3) 0 0;color:var(--graft-faint);font-size:12px;line-height:1.5}
[hidden]{display:none!important}
`;

const SCRIPT = `
const buttons = Array.from(document.querySelectorAll("button[data-choice]"));
const status = document.getElementById("status");
const warn = document.getElementById("warn");
const note = document.getElementById("note");
function setBusy(busy) {
  buttons.forEach((button) => { button.disabled = busy; });
}
function renderState(state, error) {
  if (!state) return;
  const active = document.getElementById("active");
  const manual = document.getElementById("manual");
  const site = document.getElementById("site-label");
  const account = document.getElementById("account-label");
  if (site) site.textContent = "Sign in to " + state.site;
  if (account) account.textContent = "Account: " + state.account;
  if (active) {
    active.textContent = "Use my active " + state.site + " session";
    active.hidden = !state.sourceAvailable || state.status !== "awaiting";
  }
  if (manual) manual.hidden = state.status === "verified" || state.status === "cancelled";
  if (warn) {
    warn.hidden = !state.mismatchMessage;
    warn.textContent = state.mismatchMessage || "";
  }
  if (note) {
    note.hidden = state.sourceAvailable;
    note.textContent = state.sourceAvailable ? "" : "No paired source browser is available. Sign in manually in this browser.";
  }
  if (status) {
    const text = error || state.error || state.mismatchMessage || state.detail || state.message || "";
    status.textContent = text;
    status.className = "status" + (error || state.error || state.mismatchMessage ? " err" : "");
  }
  setBusy(false);
  if (state.status !== "awaiting" && active) active.hidden = true;
}
async function choose(action) {
  setBusy(true);
  if (status) { status.textContent = "Working..."; status.className = "status"; }
  try {
    const response = await fetch(location.pathname + "/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ action }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || ("request failed (" + response.status + ")"));
    if (body.redirect) { location.assign(body.redirect); return; }
    renderState(body.state, body.ok === false ? body.error : "");
  } catch (error) {
    renderState(null, String((error && error.message) || error));
    setBusy(false);
  }
}
buttons.forEach((button) => button.addEventListener("click", () => choose(button.dataset.choice)));
`;

function actionButtons(state: UnifiedHandoffCardState): string {
  const activeLabel = `Use my active ${state.site} session`;
  const hideActive = !state.sourceAvailable || state.status !== "awaiting";
  const hideManual = state.status === "verified" || state.status === "cancelled";
  return `<div class="actions">
<button id="active" class="primary" type="button" data-choice="use-active"${hideActive ? " hidden" : ""}>${escapeHtml(activeLabel)}</button>
<button id="manual" type="button" data-choice="manual"${hideManual ? " hidden" : ""}>Sign in manually</button>
</div>`;
}

function statusText(state: UnifiedHandoffCardState): string {
  return state.error || state.mismatchMessage || state.detail || state.message || "";
}

/** One unified hand-off card: active-session approval + manual sign-in in one place. */
export function unifiedHandoffHtml(state: UnifiedHandoffCardState): string {
  const site = escapeHtml(state.site);
  const account = escapeHtml(state.account);
  const message = escapeHtml(state.message);
  const status = escapeHtml(statusText(state));
  const warn = escapeHtml(state.mismatchMessage ?? "");
  const statusClass = state.error || state.mismatchMessage ? "status err" : "status";
  const noteHidden = state.sourceAvailable ? " hidden" : "";
  const noteText = state.sourceAvailable
    ? ""
    : "No paired source browser is available. Sign in manually in this browser.";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Sign in to ${site} · Graft</title>
<style>${TOKENS}${STYLE}</style></head>
<body><main>
<p class="brand">Graft hand-off</p>
<h1 id="site-label">Sign in to ${site}</h1>
<p class="account" id="account-label">Account: ${account}</p>
<p class="message">${message}</p>
<div id="warn" class="warn"${warn ? "" : " hidden"}>${warn}</div>
<p id="status" class="${statusClass}" role="status" aria-live="polite">${status}</p>
${actionButtons(state)}
<p id="note" class="note"${noteHidden}>${escapeHtml(noteText)}</p>
</main><script>${SCRIPT}</script></body></html>`;
}

/** Clean status page for an expired, spent or refused unified hand-off link. */
export function unifiedHandoffStatusHtml(input: {
  title: string;
  heading: string;
  message: string;
}): string {
  const title = escapeHtml(input.title);
  const heading = escapeHtml(input.heading);
  const message = escapeHtml(input.message);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title><style>${TOKENS}${STYLE}</style></head>
<body><main><p class="brand">Graft hand-off</p><h1>${heading}</h1><p class="message">${message}</p></main></body></html>`;
}
