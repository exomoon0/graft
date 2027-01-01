// Durable Watchlist: zero-dependency client for Graft persistent Patch apps.
// Uses textContent everywhere, relative API URLs only, and validated http/https source links.

const API_BASE = "/patches/api/apps";
const ENTITY = "watched_item";

const state = {
  instanceId: new URLSearchParams(location.search).get("instance") || "",
  revision: 0,
  snapshot: null,
  expanded: new Set(),
};

const el = (id) => document.getElementById(id);

function setNotice(message, isError = false) {
  const node = el("notice");
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    node.className = "notice";
    return;
  }
  node.hidden = false;
  node.textContent = message;
  node.className = isError ? "notice error" : "notice";
}

function safeHref(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function formatValue(val) {
  if (val === null || val === undefined) return "—";
  if (typeof val === "number" || typeof val === "string" || typeof val === "boolean") {
    return String(val);
  }
  if (typeof val === "object") {
    if (typeof val.value === "number" || typeof val.value === "string") return String(val.value);
    if (typeof val.price === "number" || typeof val.price === "string") return String(val.price);
    return JSON.stringify(val);
  }
  return String(val);
}

function formatTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

async function apiJson(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function resolveInstance() {
  if (state.instanceId) return state.instanceId;
  const list = await apiJson(API_BASE);
  const match = (list.apps || []).find((a) => a.slug === "durable-watchlist") || list.apps?.[0];
  if (!match) {
    setNotice("No installed durable-watchlist instance found for this profile.", true);
    return null;
  }
  state.instanceId = match.instanceId;
  return state.instanceId;
}

async function loadState(force = false) {
  const id = await resolveInstance();
  if (!id) return;
  const qs = !force && state.revision > 0 ? `?sinceRevision=${state.revision}` : "";
  const snap = await apiJson(`${API_BASE}/${encodeURIComponent(id)}/state${qs}`);
  if (!snap.changed && !force) return;
  state.revision = snap.revision;
  state.snapshot = snap;
  render(snap);
}

function makeButton(label, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

function openEditForm(item) {
  el("item-form").hidden = false;
  el("f-key").value = item?.key || "";
  el("f-title").value = item?.title || "";
  el("f-source").value = item?.sourceUrl || "";
  el("f-condition").value = item?.condition || "";
  el("f-account").value = item?.account || "primary";
  el("f-site").value = item?.site || "example.com";
  el("f-operation").value = item?.operation || "get-quote";
}

function render(snap) {
  const inst = snap.instance;
  el("app-title").textContent = inst.manifest?.name || "Durable Watchlist";
  el("app-meta").textContent = `${inst.instanceId} · v${inst.manifest?.version || "1.0.0"} · schema ${inst.schemaVersion}`;
  const badge = el("app-status");
  badge.textContent = inst.status;
  badge.className = `badge ${inst.status}`;
  el("revision-label").textContent = `rev ${snap.revision} (manifest #${inst.activeRevision})`;
  el("btn-toggle-pause").textContent = inst.status === "paused" ? "Resume all" : "Pause all";

  const body = el("watchlist-body");
  body.textContent = "";
  const items = snap.items || [];
  el("empty-state").hidden = items.length > 0;

  for (const item of items) {
    const tr = document.createElement("tr");

    const titleTd = document.createElement("td");
    titleTd.textContent = item.title;
    if (item.paused) {
      const p = document.createElement("span");
      p.className = "condition-tag";
      p.textContent = "paused";
      titleTd.appendChild(p);
    }
    tr.appendChild(titleTd);

    const srcTd = document.createElement("td");
    srcTd.className = "source-cell";
    const href = safeHref(item.sourceUrl);
    if (href) {
      const a = document.createElement("a");
      a.href = href;
      a.rel = "noopener noreferrer";
      a.target = "_blank";
      a.textContent = `${item.site}:${item.operation}`;
      srcTd.appendChild(a);
    } else {
      srcTd.textContent = `${item.site}:${item.operation}`;
    }
    if (item.condition) {
      const c = document.createElement("span");
      c.className = "condition-tag";
      c.textContent = item.condition;
      srcTd.appendChild(c);
    }
    tr.appendChild(srcTd);

    const valTd = document.createElement("td");
    valTd.className = "num";
    valTd.textContent = formatValue(item.lastGoodValue ?? item.value);
    tr.appendChild(valTd);

    const chgTd = document.createElement("td");
    chgTd.className = "num";
    if (typeof item.changeDelta === "number") {
      chgTd.textContent = item.changeDelta > 0 ? `+${item.changeDelta}` : String(item.changeDelta);
      if (item.changeDelta > 0) chgTd.classList.add("delta-pos");
      if (item.changeDelta < 0) chgTd.classList.add("delta-neg");
    } else {
      chgTd.textContent = "—";
    }
    tr.appendChild(chgTd);

    const goodTd = document.createElement("td");
    goodTd.textContent = formatTime(item.lastGoodAt);
    tr.appendChild(goodTd);

    const errTd = document.createElement("td");
    if (item.errorState) {
      errTd.className = "err-cell";
      errTd.textContent = `${item.errorKind || "error"}: ${item.errorState}`;
    } else {
      errTd.className = "ok-cell";
      errTd.textContent = "ok";
    }
    tr.appendChild(errTd);

    const ctrlTd = document.createElement("td");
    const ctrl = document.createElement("div");
    ctrl.className = "controls";
    ctrl.appendChild(
      makeButton("Refresh", async () => {
        try {
          setNotice("");
          await apiJson(`${API_BASE}/${encodeURIComponent(state.instanceId)}/refresh`, {
            method: "POST",
            body: JSON.stringify({ key: item.key, account: item.account }),
          });
          await loadState(true);
        } catch (err) {
          setNotice(err.message, true);
        }
      }),
    );
    ctrl.appendChild(
      makeButton(item.paused ? "Resume" : "Pause", async () => {
        try {
          const action = item.paused ? "resume" : "pause";
          await apiJson(`${API_BASE}/${encodeURIComponent(state.instanceId)}/${action}`, {
            method: "POST",
            body: JSON.stringify({ key: item.key }),
          });
          await loadState(true);
        } catch (err) {
          setNotice(err.message, true);
        }
      }),
    );
    ctrl.appendChild(
      makeButton(state.expanded.has(item.key) ? "Hide" : "History", () => {
        if (state.expanded.has(item.key)) state.expanded.delete(item.key);
        else state.expanded.add(item.key);
        render(state.snapshot);
      }),
    );
    ctrl.appendChild(makeButton("Edit", () => openEditForm(item)));
    ctrl.appendChild(
      makeButton("Remove", async () => {
        try {
          await apiJson(
            `${API_BASE}/${encodeURIComponent(state.instanceId)}/items/${encodeURIComponent(item.key)}?entity=${encodeURIComponent(item.entity)}`,
            { method: "DELETE" },
          );
          await loadState(true);
        } catch (err) {
          setNotice(err.message, true);
        }
      }),
    );
    ctrlTd.appendChild(ctrl);
    tr.appendChild(ctrlTd);
    body.appendChild(tr);

    if (state.expanded.has(item.key)) {
      const histTr = document.createElement("tr");
      histTr.className = "history-row";
      const histTd = document.createElement("td");
      histTd.colSpan = 7;
      const entries = (snap.history || []).filter((h) => h.key === item.key);
      if (!entries.length) {
        histTd.textContent = "No history recorded yet.";
      } else {
        const ul = document.createElement("ul");
        ul.className = "history-list";
        for (const h of entries.slice(0, 15)) {
          const li = document.createElement("li");
          const parts = [formatTime(h.recordedAt), h.outcome];
          if (h.outcome === "ok") parts.push(`value=${formatValue(h.value)}`);
          if (typeof h.changeDelta === "number") parts.push(`delta=${h.changeDelta}`);
          if (h.error) parts.push(`error=${h.error}`);
          li.textContent = parts.join(" · ");
          ul.appendChild(li);
        }
        histTd.appendChild(ul);
      }
      histTr.appendChild(histTd);
      body.appendChild(histTr);
    }
  }
}

el("btn-add-toggle").addEventListener("click", () => {
  const form = el("item-form");
  if (form.hidden) openEditForm(null);
  else form.hidden = true;
});

el("btn-cancel-form").addEventListener("click", () => {
  el("item-form").hidden = true;
});

el("item-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.instanceId) return;
  const rawKey = el("f-key").value.trim();
  const title = el("f-title").value.trim();
  const key =
    rawKey ||
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) ||
    `item-${Date.now()}`;
  try {
    setNotice("");
    await apiJson(`${API_BASE}/${encodeURIComponent(state.instanceId)}/items`, {
      method: "POST",
      body: JSON.stringify({
        entity: ENTITY,
        key,
        title,
        sourceUrl: el("f-source").value.trim() || null,
        condition: el("f-condition").value.trim() || null,
        account: el("f-account").value.trim(),
        site: el("f-site").value.trim(),
        operation: el("f-operation").value.trim(),
      }),
    });
    el("item-form").hidden = true;
    await loadState(true);
  } catch (err) {
    setNotice(err.message, true);
  }
});

el("btn-refresh-all").addEventListener("click", async () => {
  if (!state.instanceId) return;
  try {
    setNotice("");
    await apiJson(`${API_BASE}/${encodeURIComponent(state.instanceId)}/refresh`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await loadState(true);
  } catch (err) {
    setNotice(err.message, true);
  }
});

el("btn-toggle-pause").addEventListener("click", async () => {
  if (!state.instanceId || !state.snapshot) return;
  const action = state.snapshot.instance.status === "paused" ? "resume" : "pause";
  try {
    setNotice("");
    await apiJson(`${API_BASE}/${encodeURIComponent(state.instanceId)}/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await loadState(true);
  } catch (err) {
    setNotice(err.message, true);
  }
});

loadState(true).catch((err) => setNotice(err.message, true));
setInterval(() => {
  loadState(false).catch(() => {});
}, 5000);
