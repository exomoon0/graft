// Production Connections page: compact searchable list grouped by profile + one detail pane,
// matching Graft's Dynamic Ink + one-material typography, spacing, navigation, and light/dark
// tokens (see approvals-html.ts). Zero decorative cards, zero gradients, zero external assets,
// zero password fields/cookies/tokens, zero success-by-cookie-presence. DOM nodes are built
// exclusively with textContent (never innerHTML).

const TOKENS = `
:root{
--graft-s-1: 4px;--graft-s-2: 8px;--graft-s-3: 12px;--graft-s-4: 16px;--graft-s-5: 20px;--graft-s-6: 24px;--graft-s-8: 32px;--graft-s-10: 40px;
--graft-font: Geist, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", sans-serif;
--graft-font-body: 13px/1.45 var(--graft-font);
--graft-shell: #141414;--graft-surface: #171717;--graft-surface-active: #1f1f1f;
--graft-hairline: rgb(255 255 255 / 9%);--graft-line: var(--graft-hairline);
--graft-needs: #f5a623;--graft-error: #c98b7e;--graft-ok: #7fb38a;
--graft-focus-ring: 0 0 0 2px var(--graft-shell), 0 0 0 4px var(--graft-needs);
--fg-1: #f3f3f1;--fg-2: #ecebe8b3;--fg-3: #ecebe873;
--ink-dry: #ffffff24;--ink-wet-hi: #ffffff40;
--fs-xs: 11.5px;--fs-sm: 12.5px;--fs-md: 13px;--fs-lg: 15px;
--fw-reg: 400;--fw-med: 500;
--r-row: 6px;--hair: 1px;
color-scheme: dark light;
}
@media (prefers-color-scheme: light){
:root{
--graft-shell: #fafaf8;--graft-surface: #f2f2ef;--graft-surface-active: #e9e9e5;
--graft-hairline: rgb(0 0 0 / 10%);--graft-line: var(--graft-hairline);
--graft-needs: #a66700;--graft-error: #a23b2c;--graft-ok: #2c6e3f;
--fg-1: #161614;--fg-2: rgb(22 22 20 / 72%);--fg-3: rgb(22 22 20 / 54%);
--ink-dry: rgb(0 0 0 / 16%);--ink-wet-hi: rgb(0 0 0 / 32%);
}
}`;

const STYLE = `
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--graft-shell);color:var(--fg-1);font:var(--graft-font-body);-webkit-text-size-adjust:100%}
header{position:sticky;top:0;z-index:2;background:var(--graft-shell);border-bottom:var(--hair) solid var(--graft-line);padding:var(--graft-s-3) var(--graft-s-4);display:flex;flex-wrap:wrap;align-items:center;gap:var(--graft-s-2) var(--graft-s-3)}
header h1{font-size:var(--fs-lg);font-weight:var(--fw-med);margin:0}
nav{display:flex;gap:var(--graft-s-3);font-size:var(--fs-xs);color:var(--fg-3)}
nav .current{color:var(--fg-1);font-weight:var(--fw-med)}
.meta{margin-left:auto;color:var(--fg-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
.toolbar{display:flex;flex-wrap:wrap;gap:var(--graft-s-2);padding:var(--graft-s-2) var(--graft-s-4);border-bottom:var(--hair) solid var(--graft-line);align-items:center}
.toolbar input{flex:1 1 200px;min-width:140px;height:28px;padding:0 var(--graft-s-2);background:var(--graft-surface);color:var(--fg-1);border:var(--hair) solid var(--ink-dry);border-radius:var(--r-row);font:inherit;font-size:var(--fs-xs)}
.toolbar select{height:28px;padding:0 var(--graft-s-2);background:var(--graft-surface);color:var(--fg-1);border:var(--hair) solid var(--ink-dry);border-radius:var(--r-row);font:inherit;font-size:var(--fs-xs)}
.toolbar input:focus-visible,.toolbar select:focus-visible,button:focus-visible{outline:none;box-shadow:var(--graft-focus-ring)}
.workspace{display:grid;grid-template-columns:minmax(260px,380px) minmax(0,1fr);min-height:calc(100vh - 96px)}
.list-pane{border-right:var(--hair) solid var(--graft-line);overflow:auto}
.group-header{padding:var(--graft-s-2) var(--graft-s-4);font-size:var(--fs-xs);font-weight:var(--fw-med);color:var(--fg-3);background:var(--graft-surface);border-bottom:var(--hair) solid var(--graft-line);text-transform:uppercase;letter-spacing:.04em}
.row-btn{width:100%;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px var(--graft-s-2);text-align:left;padding:var(--graft-s-2) var(--graft-s-4);background:transparent;color:var(--fg-1);border:0;border-bottom:var(--hair) solid var(--graft-line);font:inherit;cursor:pointer}
.row-btn:hover{background:var(--graft-surface)}
.row-btn[aria-current="true"]{background:var(--graft-surface-active)}
.row-site{font-weight:var(--fw-med);overflow-wrap:anywhere}
.row-sub{font-size:var(--fs-xs);color:var(--fg-3);overflow-wrap:anywhere}
.status{font-size:var(--fs-xs);font-weight:var(--fw-med);white-space:nowrap;text-align:right}
.status-confirmed{color:var(--graft-ok)}
.status-stale{color:var(--graft-needs)}
.status-signed_out,.status-denied{color:var(--graft-error)}
.status-unknown{color:var(--fg-3)}
.checked{font-size:var(--fs-xs);color:var(--fg-3);font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right}
.detail-pane{padding:var(--graft-s-4) var(--graft-s-5);overflow:auto}
.detail-head{display:flex;flex-wrap:wrap;gap:var(--graft-s-2);align-items:baseline;padding-bottom:var(--graft-s-3);border-bottom:var(--hair) solid var(--graft-line)}
.detail-title{margin:0;font-size:var(--fs-lg);font-weight:var(--fw-med);overflow-wrap:anywhere}
.detail-meta{display:grid;grid-template-columns:110px minmax(0,1fr);gap:4px var(--graft-s-3);margin:var(--graft-s-3) 0;font-size:var(--fs-xs)}
.detail-meta dt{color:var(--fg-3)}
.detail-meta dd{margin:0;color:var(--fg-1);overflow-wrap:anywhere}
.section{padding:var(--graft-s-3) 0;border-top:var(--hair) solid var(--graft-line)}
.section h2{margin:0 0 var(--graft-s-2);font-size:var(--fs-xs);font-weight:var(--fw-med);color:var(--fg-3);text-transform:uppercase;letter-spacing:.04em}
.plain-list{list-style:none;margin:0;padding:0;display:grid;gap:0}
.plain-list li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--graft-s-2);padding:6px 0;border-bottom:var(--hair) solid var(--graft-line);font-size:var(--fs-xs)}
.plain-list li:last-child{border-bottom:0}
.grow{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.muted{color:var(--fg-3)}
.actions{display:flex;flex-wrap:wrap;gap:var(--graft-s-2);margin-top:var(--graft-s-3)}
button.act{height:28px;padding:0 var(--graft-s-3);border:var(--hair) solid var(--ink-dry);border-radius:var(--r-row);background:transparent;color:var(--fg-1);font:inherit;font-size:var(--fs-xs);font-weight:var(--fw-med);cursor:pointer}
button.act:hover:not(:disabled){border-color:var(--ink-wet-hi)}
button.act.verify{color:var(--graft-needs);border-color:var(--graft-needs)}
button.act.revoke{color:var(--graft-error);border-color:transparent;padding:0 var(--graft-s-2);height:24px}
button.act.revoke:hover:not(:disabled){border-color:var(--graft-error)}
button.act:disabled{opacity:.5;cursor:default}
.banner{padding:var(--graft-s-2) var(--graft-s-3);border-left:2px solid var(--graft-needs);background:var(--graft-surface);font-size:var(--fs-xs);color:var(--fg-2);margin:var(--graft-s-2) 0}
.banner.denied,.banner.err{border-left-color:var(--graft-error);color:var(--graft-error)}
.empty{padding:var(--graft-s-8) var(--graft-s-4);font-size:var(--fs-sm);color:var(--fg-3)}
.empty strong{display:block;color:var(--fg-1);font-weight:var(--fw-med);margin-bottom:var(--graft-s-1)}
.note{padding:var(--graft-s-2) var(--graft-s-4);border-top:var(--hair) solid var(--graft-line);font-size:var(--fs-xs);color:var(--fg-3)}
.back-btn{display:none;margin-bottom:var(--graft-s-2)}
[hidden]{display:none!important}
@media (max-width:680px){
.workspace{grid-template-columns:1fr}
.list-pane{border-right:0}
.workspace.has-selection .list-pane{display:none}
.workspace:not(.has-selection) .detail-pane{display:none}
.back-btn{display:inline-flex;align-items:center}
}
`;

const SCRIPT = `
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
const token = params.get("token") || params.get("t") || new URLSearchParams(location.search).get("t") || "";
if (token) history.replaceState(null, "", location.pathname);
let allConnections = [];
let selectedId = "";
let deniedBanner = "";
let actionNotice = "";
let actionError = "";

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function statusText(state) {
  if (state === "confirmed") return "confirmed";
  if (state === "stale") return "stale";
  if (state === "signed_out") return "signed out";
  if (state === "denied") return "denied";
  return "unknown";
}

function checkedLabel(iso) {
  if (!iso) return "not checked";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown time";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return "checked just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return "checked " + min + "m ago";
  const hr = Math.floor(min / 60);
  if (hr < 24) return "checked " + hr + "h ago";
  return "checked " + Math.floor(hr / 24) + "d ago";
}

function postJson(path, body) {
  return fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-graft-connections-token": token },
    body: JSON.stringify(body),
  }).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      throw new Error("denied: " + (data.error || ("HTTP " + res.status)));
    }
    if (!res.ok) throw new Error(data.error || ("request failed (" + res.status + ")"));
    return data;
  });
}

function filtered() {
  const q = ($("filter-q").value || "").trim().toLowerCase();
  const st = $("filter-state").value || "";
  return allConnections.filter((c) => {
    if (st && c.state !== st) return false;
    if (!q) return true;
    const hay = [c.profile, c.site, c.origin, c.account || "", c.state, ...(c.principals || [])].join(" ").toLowerCase();
    return hay.includes(q);
  });
}

function renderList(rows) {
  const host = $("list");
  host.replaceChildren();
  $("count").textContent = rows.length === 1 ? "1 connection" : rows.length + " connections";
  if (!rows.length) {
    const empty = el("div", undefined, "empty");
    empty.append(
      el("strong", deniedBanner ? "Access denied" : "No connections found"),
      document.createTextNode(deniedBanner || "Verified sites and scoped read grants appear here grouped by profile."),
    );
    host.append(empty);
    return;
  }
  const groups = new Map();
  for (const row of rows) {
    const key = row.profile || "default";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const [profile, entries] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    host.append(el("div", "Profile · " + profile, "group-header"));
    for (const c of entries) {
      const btn = el("button", undefined, "row-btn");
      btn.type = "button";
      btn.setAttribute("aria-current", c.id === selectedId ? "true" : "false");
      btn.append(
        el("span", c.origin || c.site, "row-site"),
        el("span", statusText(c.state), "status status-" + c.state),
        el("span", c.account || "unverified account", "row-sub"),
        el("span", checkedLabel(c.verifiedAt), "checked"),
      );
      btn.addEventListener("click", () => {
        selectedId = c.id;
        actionNotice = "";
        actionError = "";
        $("workspace").classList.add("has-selection");
        render();
      });
      host.append(btn);
    }
  }
}

function renderSection(title, items, buildRow, emptyText) {
  const sec = el("section", undefined, "section");
  sec.append(el("h2", title));
  if (!items.length) {
    sec.append(el("div", emptyText, "muted"));
    return sec;
  }
  const ul = el("ul", undefined, "plain-list");
  for (const item of items) ul.append(buildRow(item));
  sec.append(ul);
  return sec;
}

function revokeScoped(payload, label) {
  actionError = "";
  actionNotice = "";
  postJson("/connections/revoke", payload)
    .then((res) => {
      actionNotice = "Revoked " + (res.revoked || 0) + " grant(s): " + label + ".";
      return refresh();
    })
    .catch((e) => {
      actionError = String(e.message || e);
      render();
    });
}

function renderDetail(rows) {
  const pane = $("detail");
  pane.replaceChildren();
  const back = el("button", "Back to list", "act back-btn");
  back.type = "button";
  back.addEventListener("click", () => {
    selectedId = "";
    $("workspace").classList.remove("has-selection");
    render();
  });
  pane.append(back);

  const selected = rows.find((c) => c.id === selectedId) || null;
  if (!selected) {
    const empty = el("div", undefined, "empty");
    empty.append(
      el("strong", deniedBanner ? "Access denied" : "Select a connection"),
      document.createTextNode(deniedBanner || "Pick a site from the list to inspect operations, principal access, Patches, Watchers, and scoped revoke controls."),
    );
    pane.append(empty);
    return;
  }

  const head = el("div", undefined, "detail-head");
  head.append(
    el("h2", selected.origin || selected.site, "detail-title"),
    el("span", statusText(selected.state), "status status-" + selected.state),
  );
  pane.append(head);

  if (selected.state === "stale") {
    pane.append(el("div", "Stale verification: " + (selected.staleReason || "re-verify before relying on this account."), "banner"));
  } else if (selected.state === "signed_out") {
    pane.append(el("div", "Signed out on last check. Cookie presence alone never marks a connection confirmed.", "banner denied"));
  } else if (selected.state === "unknown") {
    pane.append(el("div", "Unconfirmed state: " + (selected.staleReason || "no verified signed-in account yet."), "banner"));
  }
  if (actionNotice) pane.append(el("div", actionNotice, "banner"));
  if (actionError) pane.append(el("div", actionError, "banner err"));

  const meta = el("dl", undefined, "detail-meta");
  meta.append(
    el("dt", "Profile"), el("dd", selected.profile),
    el("dt", "Site"), el("dd", selected.site),
    el("dt", "Account"), el("dd", selected.account || "unverified"),
    el("dt", "Checked"), el("dd", selected.verifiedAt ? checkedLabel(selected.verifiedAt) + " (" + selected.verifiedAt + ")" : "never verified"),
  );
  pane.append(meta);

  const actions = el("div", undefined, "actions");
  const verifyBtn = el("button", "Verify (read-only)", "act verify");
  verifyBtn.type = "button";
  verifyBtn.addEventListener("click", () => {
    verifyBtn.disabled = true;
    actionError = "";
    actionNotice = "Checking " + selected.origin + " (" + selected.profile + ") read-only\u2026";
    render();
    postJson("/connections/check", { site: selected.origin, profile: selected.profile })
      .then((res) => {
        actionNotice = res.reason || ("Status: " + statusText(res.state));
        return refresh();
      })
      .catch((e) => {
        actionNotice = "";
        actionError = String(e.message || e);
        render();
      });
  });
  actions.append(verifyBtn);
  pane.append(actions);

  pane.append(renderSection(
    "Operations",
    selected.operations || [],
    (op) => {
      const li = el("li");
      li.append(el("span", op.id + " (" + op.effect + ")", "grow"));
      const holders = Array.isArray(op.grantedTo) ? op.grantedTo : [];
      if (holders.length) li.append(el("span", holders.join(", "), "muted"));
      for (const principal of holders) {
        const b = el("button", "Revoke " + principal, "act revoke");
        b.type = "button";
        b.addEventListener("click", () => revokeScoped({ principal, site: selected.site, operation: op.id }, principal + " on " + op.id));
        li.append(b);
      }
      return li;
    },
    "No operations recorded for this site.",
  ));

  pane.append(renderSection(
    "Access by principal",
    selected.principals || [],
    (principal) => {
      const li = el("li");
      li.append(el("span", principal, "grow"));
      const b = el("button", "Revoke scoped access", "act revoke");
      b.type = "button";
      b.addEventListener("click", () => revokeScoped({ principal, site: selected.site }, principal + " on " + selected.site));
      li.append(b);
      return li;
    },
    "No principals currently hold live read access.",
  ));

  pane.append(renderSection(
    "Patches",
    selected.patches || [],
    (patch) => {
      const li = el("li");
      li.append(el("span", patch.title ? patch.title + " (" + patch.slug + ")" : patch.slug, "grow"));
      return li;
    },
    "No Patches linked to this site.",
  ));

  pane.append(renderSection(
    "Watchers",
    selected.watchers || [],
    (w) => {
      const li = el("li");
      li.append(el("span", w.title, "grow"), el("span", w.enabled ? "active" : "paused", "muted"));
      return li;
    },
    "No Watchers linked to this site.",
  ));
}

function render() {
  const rows = filtered();
  if (!selectedId && rows.length && window.innerWidth > 680) selectedId = rows[0].id;
  if (selectedId && !rows.some((r) => r.id === selectedId)) selectedId = window.innerWidth > 680 && rows[0] ? rows[0].id : "";
  $("workspace").classList.toggle("has-selection", Boolean(selectedId));
  renderList(rows);
  renderDetail(rows);
}

function refresh() {
  return fetch("/connections/state?t=" + encodeURIComponent(token), {
    headers: { "x-graft-connections-token": token },
  })
    .then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (r.status === 401 || r.status === 403) {
        deniedBanner = body.error || "Missing or invalid access token — reopen the Connections link from Graft.";
        allConnections = [];
        return;
      }
      if (!r.ok) throw new Error(body.error || ("connections state (" + r.status + ")"));
      deniedBanner = "";
      allConnections = Array.isArray(body.connections) ? body.connections : [];
    })
    .catch((e) => {
      deniedBanner = String(e.message || e);
      allConnections = [];
    })
    .finally(render);
}

$("filter-q").addEventListener("input", render);
$("filter-state").addEventListener("change", render);
refresh();
`;

export function connectionsHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connections · Graft</title><style>${TOKENS}${STYLE}</style></head>
<body>
<header>
  <h1>Connections</h1>
  <nav aria-label="Local surfaces"><span class="current">Connections</span></nav>
  <span class="meta" id="count">…</span>
</header>
<div class="toolbar" aria-label="Filter connections">
  <input id="filter-q" type="search" placeholder="Search profile, site, account, or principal" autocomplete="off">
  <select id="filter-state" aria-label="Filter by status">
    <option value="">All statuses</option>
    <option value="confirmed">confirmed</option>
    <option value="stale">stale</option>
    <option value="unknown">unknown</option>
    <option value="signed_out">signed out</option>
  </select>
</div>
<main class="workspace" id="workspace">
  <section class="list-pane" id="list" aria-label="Connections grouped by profile"></section>
  <section class="detail-pane" id="detail" aria-label="Connection details"></section>
</main>
<footer class="note">Read-only verification metadata and explicit principal grants only. Passwords, raw cookies, and bearer tokens are never shown; cookie presence never counts as verified.</footer>
<script>${SCRIPT}</script></body></html>`;
}
