// The approvals page: every tab paused on the user, in one place. No external scripts, styles
// or fonts; rows arrive over Server-Sent Events and actions post back as JSON. Loading the page
// only reads state — nothing here focuses a tab; only the explicit Hand Back button (or an
// Open Live Tab link, when a viewer relay is wired) moves anyone anywhere.
//
// Style values carry Graft's design tokens inline (final cascade):
// the Dynamic Ink block (--fg-*, --fs-*, --r-*, --ink-*) and the one-material block
// (--graft-shell, --graft-surface, --graft-hairline, --graft-needs, --graft-error, --graft-s-*).
// Like the engine's cursor tokens, this daemon-served page inlines the same values because it
// cannot load the extension's stylesheet. Layout rules follow the existing hand-off surfaces:
// the chat hand-off card (chat.css .handoff-card) and the side panel's waiting rows
// (sidepanel.css .panel-waiting) — quiet type and hairlines, ochre only on Approve (its text
// and a tinted fill), the one control that finishes the wait. Rows are one centred 720px
// column of hairline rows, not boxed cards; Cancel sits apart, text-only and restrained.

const TOKENS = `
:root{
--graft-s-1: 4px;--graft-s-2: 8px;--graft-s-3: 12px;--graft-s-4: 16px;--graft-s-5: 20px;--graft-s-6: 24px;--graft-s-8: 32px;--graft-s-10: 40px;
--graft-font: Geist, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", sans-serif;
--graft-font-body: 13.5px/1.5 var(--graft-font);
--graft-r-sm: 8px;--graft-r-md: 10px;--graft-r-lg: 14px;--graft-r-full: 999px;
--graft-shell: #141414;--graft-surface: #171717;--graft-surface-raised: #1f1f1f;
--graft-hairline: rgb(255 255 255 / 7%);--graft-line: var(--graft-hairline);
--graft-text: #f2f2f2;--graft-muted: #9b9b9b;--graft-faint: #8f8f8f;
--graft-needs: #f5a623;--graft-error: #c98b7e;
--graft-focus-ring: 0 0 0 2px var(--graft-shell), 0 0 0 4px color-mix(in srgb, var(--graft-needs) 70%, transparent);
--fg-1: #f3f3f1;--fg-2: #ecebe8a3;--fg-3: #ecebe866;
--ink-dry: #ffffff1f;--ink-wet-hi: #ffffff33;
--fs-xs: 11.5px;--fs-sm: 12.5px;--fs-md: 13.5px;--fs-lg: 15px;--lh: 1.5;
--fw-reg: 400;--fw-med: 500;
--r-pill: 999px;--r-card: 12px;--r-row: 8px;--hair: 1px;
--t-fast: 120ms;--ease: cubic-bezier(0.2, 0.7, 0.2, 1);
color-scheme: dark;
}`;

const STYLE = `
*{box-sizing:border-box}
body{margin:0;background:var(--graft-shell);color:var(--fg-1);font:var(--graft-font-body);-webkit-text-size-adjust:100%}
header{position:sticky;top:0;background:var(--graft-shell);display:flex;flex-wrap:wrap;gap:var(--graft-s-1) var(--graft-s-3);align-items:baseline;padding:var(--graft-s-4);border-bottom:var(--hair) solid var(--graft-line);z-index:1;max-width:720px;margin:0 auto}
h1{font-size:var(--fs-lg);font-weight:var(--fw-med);margin:0;flex:1 1 auto}
.meta{color:var(--fg-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
#status.live{color:var(--fg-2)}
main{padding:var(--graft-s-2) var(--graft-s-4) var(--graft-s-10);max-width:720px;margin:0 auto}
#list{display:block}
.card{display:grid;gap:var(--graft-s-2);background:transparent;border:0;border-bottom:var(--hair) solid var(--graft-line);padding:var(--graft-s-4) 0;color:var(--fg-1);font-size:var(--fs-md);line-height:var(--lh);min-width:0}
.card-top{display:flex;flex-wrap:wrap;gap:var(--graft-s-1) var(--graft-s-2);align-items:baseline}
.site{font-weight:var(--fw-med);overflow-wrap:anywhere}
.chip{font-size:var(--fs-xs);font-weight:var(--fw-med);color:var(--fg-2);border:var(--hair) solid var(--ink-dry);border-radius:var(--r-pill);padding:1px var(--graft-s-2);white-space:nowrap}
.elapsed{margin-left:auto;color:var(--fg-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums;white-space:nowrap}
.message{margin:0;overflow-wrap:anywhere}
.sub{color:var(--fg-3);font-size:var(--fs-xs);overflow-wrap:anywhere}
.order{border:var(--hair) solid var(--graft-line);border-radius:var(--r-row);padding:var(--graft-s-2) var(--graft-s-3);display:grid;gap:var(--graft-s-1);min-width:0}
.order-title{font-size:var(--fs-xs);color:var(--fg-3);font-weight:var(--fw-med)}
.order-items{list-style:none;margin:0;padding:0;display:grid;gap:2px}
.order-item{display:flex;flex-wrap:wrap;gap:var(--graft-s-2);align-items:baseline;min-width:0}
.order-name{flex:1 1 200px;overflow-wrap:anywhere}
.order-qty,.order-price{color:var(--fg-2);font-size:var(--fs-sm);font-variant-numeric:tabular-nums}
.order-lines{display:grid;grid-template-columns:1fr auto;gap:2px var(--graft-s-3);margin:0;font-size:var(--fs-sm)}
.order-lines dt{color:var(--fg-3);margin:0}
.order-lines dd{margin:0;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.order-total{color:var(--fg-1);font-weight:var(--fw-med)}
.order-flag{color:var(--graft-needs);font-size:var(--fs-xs);font-weight:var(--fw-med)}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--graft-s-2)}
.actions button,.actions a.btn{height:30px;padding:0 var(--graft-s-3);border:var(--hair) solid var(--ink-dry);border-radius:var(--r-row);background:transparent;color:var(--fg-1);font:inherit;font-weight:var(--fw-med);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;transition:border-color var(--t-fast) var(--ease)}
.actions button:hover:not(:disabled),.actions a.btn:hover{border-color:var(--ink-wet-hi)}
.actions .approve{color:var(--graft-needs)}
.actions .approve{background:color-mix(in srgb,var(--graft-needs) 16%,transparent);border-color:color-mix(in srgb,var(--graft-needs) 45%,transparent)}
.actions .approve:hover{background:color-mix(in srgb,var(--graft-needs) 24%,transparent)}
.actions .cancel{border-color:transparent;background:transparent;color:var(--fg-3);font-weight:var(--fw-reg);margin-left:auto}
.actions .cancel:hover{border-color:transparent;background:transparent;color:var(--fg-2)}
.actions button:disabled{opacity:.5;cursor:default}
.actions button:focus-visible,.actions a.btn:focus-visible{outline:none;box-shadow:var(--graft-focus-ring)}
.err{color:var(--graft-error);font-size:var(--fs-sm)}
.empty{text-align:center;color:var(--fg-3);padding:var(--graft-s-8) var(--graft-s-4);font-size:var(--fs-sm)}
.empty strong{display:block;color:var(--fg-1);font-size:var(--fs-lg);font-weight:var(--fw-med);margin-bottom:var(--graft-s-1)}
[hidden]{display:none!important}
@media (pointer:coarse){.actions button,.actions a.btn{min-height:44px}}
@media (min-width:760px){header{padding:var(--graft-s-4) var(--graft-s-6)}main{padding:var(--graft-s-3) var(--graft-s-6) var(--graft-s-10)}}
`;

const SCRIPT = `
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
const token = params.get("token") || params.get("t") || new URLSearchParams(location.search).get("t") || "";
if (token) history.replaceState(null, "", location.pathname);
function el(tag, text, cls) { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; }
function elapsedText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "waiting just now";
  const m = Math.floor(s / 60);
  if (m < 60) return "waiting " + m + "m";
  const h = Math.floor(m / 60);
  return m % 60 ? "waiting " + h + "h " + (m % 60) + "m" : "waiting " + h + "h";
}
function orderText(value) { return value === undefined || value === null ? "" : String(value); }
function orderSummary(order, previousTotal) {
  const box = el("div", undefined, "order");
  box.append(el("div", "Order summary", "order-title"));
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length) {
    const list = el("ul", undefined, "order-items");
    items.forEach(function (item, index) {
      const row = el("li", undefined, "order-item");
      const name = typeof item === "string" ? item : (item && item.name) || "";
      let qty = "";
      const quantities = order.quantities;
      if (Array.isArray(quantities)) qty = quantities[index] !== undefined ? quantities[index] : "";
      else if (quantities && typeof quantities === "object") qty = quantities[name] !== undefined ? quantities[name] : "";
      else if (quantities !== undefined && items.length === 1) qty = quantities;
      if (qty === "" && item && typeof item === "object" && item.quantity !== undefined) qty = item.quantity;
      row.append(el("span", name, "order-name"));
      if (orderText(qty) !== "") row.append(el("span", "\u00d7 " + orderText(qty), "order-qty"));
      if (item && typeof item === "object" && item.price !== undefined) row.append(el("span", orderText(item.price), "order-price"));
      list.append(row);
    });
    box.append(list);
  } else if (order.quantities !== undefined) {
    const qty = Array.isArray(order.quantities) ? order.quantities.join(", ") :
      typeof order.quantities === "object" ? Object.entries(order.quantities).map(function (pair) { return pair[0] + " \u00d7 " + pair[1]; }).join(", ") : orderText(order.quantities);
    if (qty) box.append(el("div", "Quantities: " + qty, "sub"));
  }
  const lines = el("dl", undefined, "order-lines");
  function addLine(label, value, cls) {
    if (orderText(value) === "") return;
    lines.append(el("dt", label), el("dd", orderText(value), cls || ""));
  }
  const fees = order.fees;
  if (Array.isArray(fees)) fees.forEach(function (fee) { addLine((fee && fee.label) || "Fee", fee && fee.amount); });
  else if (fees && typeof fees === "object") Object.entries(fees).forEach(function (pair) { addLine(pair[0], pair[1]); });
  else addLine("Fees", fees);
  addLine("Tax", order.tax);
  addLine("Shipping", order.shipping);
  addLine("Total", order.total, "order-total");
  if (lines.childNodes.length) box.append(lines);
  if (previousTotal !== undefined && previousTotal !== null && previousTotal !== "") {
    box.append(el("div", "Total changed from the approved " + orderText(previousTotal) + " \u2014 re-check before paying", "order-flag"));
  }
  return box;
}
function act(id, action, card) {
  const buttons = card.querySelectorAll("button");
  buttons.forEach((b) => { b.disabled = true; });
  const note = card.querySelector(".err");
  if (note) note.textContent = "";
  fetch("/approvals/action", {
    method: "POST",
    headers: { "content-type": "application/json", "x-graft-approvals-token": token },
    body: JSON.stringify({ id, action }),
  }).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (action === "takeover" && body.viewerUrl) window.open(body.viewerUrl, "_blank", "noopener");
    if (!res.ok) throw new Error(body.error || ("request failed (" + res.status + ")"));
    if (action === "takeover") {
      buttons.forEach((b) => { b.disabled = false; });
      const sub = card.querySelector(".sub");
      if (sub) sub.textContent = (sub.textContent ? sub.textContent + " · " : "") + "you took over in its tab";
      return;
    }
    if (action === "approve-carryover") {
      buttons.forEach((b) => { b.disabled = false; });
      const sub = card.querySelector(".sub");
      if (sub) sub.textContent = (sub.textContent ? sub.textContent + " · " : "") + "carryover approved for this exact scope";
      return;
    }
    card.remove();
    renderCount();
  }).catch((e) => {
    buttons.forEach((b) => { b.disabled = false; });
    if (note) note.textContent = String(e.message || e);
  });
}
function renderCount() {
  const n = document.querySelectorAll("#list .card").length;
  $("count").textContent = n === 1 ? "1 waiting" : n + " waiting";
  $("empty").hidden = n > 0;
}
function render(entries) {
  const list = $("list");
  list.replaceChildren();
  for (const e of entries) {
    const card = el("article", undefined, "card");
    const top = el("div", undefined, "card-top");
    top.append(el("span", e.site || "unknown site", "site"), el("span", e.kindLabel || "Hand-off", "chip"));
    top.append(el("span", elapsedText(e.elapsedMs || 0), "elapsed"));
    card.append(top);
    card.append(el("p", e.message || "Graft needs you in this tab.", "message"));
    const details = [e.routineTitle ? "routine " + e.routineTitle : "", e.url || "", "tab " + e.tabId].filter(Boolean);
    card.append(el("div", details.join(" · "), "sub"));
    if (e.order) card.append(orderSummary(e.order, e.previousTotal));
    else if (e.previousTotal) card.append(el("div", "Total changed from the approved " + e.previousTotal + " \u2014 re-check before paying", "order-flag"));
    if (e.carryover) {
      const c = e.carryover;
      const origins = Array.isArray(c.origins) ? c.origins.join(", ") : "";
      card.append(el("div", "Carryover: " + c.site + " (" + c.account + ") from " + c.sourceHost + "/" + c.sourceProfile + " to " + c.destHost + "/" + c.destProfile + (origins ? " · " + origins : ""), "sub"));
    }
    card.append(el("div", undefined, "err"));
    const actions = el("div", undefined, "actions");
    if (e.carryover) {
      const carry = el("button", "Approve carryover", "approve"); carry.type = "button";
      carry.addEventListener("click", () => act(e.id, "approve-carryover", card));
      actions.append(carry);
    }
    const approve = el("button", "Approve", "approve"); approve.type = "button";
    approve.addEventListener("click", () => act(e.id, "approve", card));
    actions.append(approve);
    if (e.viewerUrl) {
      const view = el("a", "Open Live Tab", "btn"); view.href = e.viewerUrl; view.target = "_blank"; view.rel = "noopener";
      actions.append(view);
    } else {
      const back = el("button", "Take Over"); back.type = "button";
      back.addEventListener("click", () => act(e.id, "takeover", card));
      actions.append(back);
    }
    const cancel = el("button", "Cancel", "cancel"); cancel.type = "button";
    cancel.addEventListener("click", () => act(e.id, "cancel", card));
    actions.append(cancel);
    card.append(actions);
    list.append(card);
  }
  $("empty").hidden = entries.length > 0;
  $("count").textContent = entries.length === 1 ? "1 waiting" : entries.length + " waiting";
}
const source = new EventSource("/approvals/events?t=" + encodeURIComponent(token));
source.addEventListener("open", () => { $("status").textContent = "live"; $("status").className = "live"; });
source.addEventListener("error", () => { $("status").textContent = "reconnecting"; $("status").className = ""; });
source.addEventListener("snapshot", (e) => { try { render(JSON.parse(e.data).entries || []); } catch { /* keep last list */ } });
fetch("/approvals/state?t=" + encodeURIComponent(token), { headers: { "x-graft-approvals-token": token } })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error("approvals state (" + r.status + ")"))))
  .then((s) => render(s.entries || []))
  .catch((e) => { const n = $("loaderr"); n.hidden = false; n.textContent = String(e.message || e) + " — reopen the approvals link from Graft."; });
`;

export function approvalsHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Waiting on you · Graft approvals</title><style>${TOKENS}${STYLE}</style></head>
<body><header><h1>Waiting on you</h1><span class="meta" id="status">connecting</span>
<span class="meta" id="count">…</span></header>
<main><p class="err" id="loaderr" hidden></p>
<div id="list" role="list" aria-label="Tabs waiting on you"></div>
<div class="empty" id="empty" hidden><strong>Nothing is waiting on you</strong>
Every paused tab will appear here with what it needs.</div></main>
<script>${SCRIPT}</script></body></html>`;
}
