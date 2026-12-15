// Watcher Dashboard - a polished example Patch page.
//
// Data comes only from the daemon's own loopback api, fetched same-origin:
//
//   GET  /patches/api/watchers?lastN=10        -> {watchers: [...]}
//   POST /patches/api/site-call {site, operation, params}
//                                             -> {data, provenance: {...}}
//
// Both are read-only (site-call is allowlist-reads-only on the daemon, refused 403
// for anything else), so a refresh costs zero model tokens and can never write.
// Edit SITE / OPERATION below to point the list at a real mapped read on your
// machine (see siteMapper.operations(site) or help('sites')). Keep the fetch
// URLs relative: never fetch arbitrary or cross-origin URLs from a Patch.

export const SITE = "example.com";
export const OPERATION = "list-items";
export const SITE_PARAMS = {};

/** The records inside a site-call `data` answer: an array, or rows/items/results. */
export function rowsFromData(data) {
  if (Array.isArray(data)) return data;
  if (data !== null && typeof data === "object") {
    for (const key of ["rows", "items", "results"]) {
      if (Array.isArray(data[key])) return data[key];
    }
  }
  return [];
}

/** A safe display string for any api value. Rendering uses textContent, never HTML. */
export function formatValue(value) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** [field, displayValue] pairs for a watcher's latest values, in field order. */
export function latestEntries(watcher) {
  const latest =
    watcher !== null && typeof watcher === "object" && !Array.isArray(watcher)
      ? watcher.latest
      : undefined;
  if (latest === null || typeof latest !== "object" || Array.isArray(latest)) return [];
  return Object.entries(latest).map(([field, value]) => [field, formatValue(value)]);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorMessage(body, fallback) {
  return isRecord(body) && typeof body.error === "string" && body.error ? body.error : fallback;
}

async function fetchWatchers() {
  const response = await fetch("/patches/api/watchers?lastN=10");
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(errorMessage(body, "Watchers request failed."));
  return Array.isArray(body.watchers) ? body.watchers : [];
}

async function fetchItems() {
  const response = await fetch("/patches/api/site-call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ site: SITE, operation: OPERATION, params: SITE_PARAMS }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(errorMessage(body, "Site read failed."));
  return rowsFromData(body.data);
}

function timeElement(iso, className) {
  const node = element("time", className);
  if (typeof iso === "string" && iso) {
    const date = new Date(iso);
    if (!Number.isNaN(date.getTime())) {
      node.dateTime = iso;
      node.textContent = date.toLocaleString();
      return node;
    }
  }
  node.textContent = "—";
  return node;
}

function fieldList(entries) {
  const list = element("dl", "field-list");
  for (const [field, value] of entries) {
    const wrap = element("div", "field-row");
    wrap.append(element("dt", undefined, field), element("dd", undefined, value));
    list.append(wrap);
  }
  return list;
}

function renderWatchers(watchers) {
  const list = document.getElementById("watchers-list");
  const empty = document.getElementById("watchers-empty");
  list.replaceChildren();
  empty.hidden = watchers.length > 0;
  for (const watcher of watchers) {
    if (!isRecord(watcher)) continue;
    const card = element("article", "card");
    const heading = element("h3", "card-title", formatValue(watcher.title ?? watcher.routineId));
    const badge = element(
      "span",
      watcher.enabled ? "badge badge-on" : "badge badge-paused",
      watcher.enabled ? "On" : "Paused",
    );
    const headingRow = element("div", "card-heading");
    headingRow.append(heading, badge);
    card.append(headingRow);

    const meta = element("p", "card-meta");
    meta.append(document.createTextNode("Next check: "), timeElement(watcher.nextDueAt));
    meta.append(document.createTextNode(" · Updated: "), timeElement(watcher.updatedAt));
    card.append(meta);

    const entries = latestEntries(watcher);
    if (entries.length) card.append(fieldList(entries));
    else card.append(element("p", "card-empty", "No readings recorded yet."));
    list.append(card);
  }
}

function rowTitle(row, index) {
  if (isRecord(row)) {
    for (const key of ["title", "name", "id"]) {
      if (row[key] !== undefined && row[key] !== null && row[key] !== "") {
        return formatValue(row[key]);
      }
    }
  }
  return `Item ${index + 1}`;
}

function rowEntries(row, title) {
  if (!isRecord(row)) return [["value", formatValue(row)]];
  return Object.entries(row)
    .filter(
      ([field, value]) =>
        !(["title", "name", "id"].includes(field) && formatValue(value) === title),
    )
    .map(([field, value]) => [field, formatValue(value)]);
}

function renderItems(rows) {
  const list = document.getElementById("items-list");
  const empty = document.getElementById("items-empty");
  list.replaceChildren();
  empty.hidden = rows.length > 0;
  rows.forEach((row, index) => {
    const card = element("article", "card");
    const title = rowTitle(row, index);
    card.append(element("h3", "card-title", title));
    const entries = rowEntries(row, title);
    if (entries.length) card.append(fieldList(entries));
    list.append(card);
  });
}

let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const status = document.getElementById("status");
  const error = document.getElementById("error");
  const button = document.getElementById("refresh");
  const updated = document.getElementById("updated");
  error.hidden = true;
  error.textContent = "";
  status.textContent = "Refreshing…";
  button.disabled = true;
  document.getElementById("watchers-list").setAttribute("aria-busy", "true");
  document.getElementById("items-list").setAttribute("aria-busy", "true");
  try {
    const [watchersResult, itemsResult] = await Promise.allSettled([fetchWatchers(), fetchItems()]);
    const problems = [];
    if (watchersResult.status === "fulfilled") renderWatchers(watchersResult.value);
    else problems.push(watchersResult.reason?.message ?? "Watchers request failed.");
    if (itemsResult.status === "fulfilled") renderItems(itemsResult.value);
    else problems.push(itemsResult.reason?.message ?? "Site read failed.");
    const source = document.getElementById("items-source");
    if (source) source.textContent = `Site items · ${SITE} / ${OPERATION}`;
    if (problems.length) {
      error.textContent = `Could not refresh everything: ${problems.join(" ")}`;
      error.hidden = false;
      status.textContent = "Refresh incomplete — showing the last good data above.";
    } else {
      if (watchersResult.status === "fulfilled" || itemsResult.status === "fulfilled") {
        const now = new Date();
        updated.dateTime = now.toISOString();
        updated.textContent = now.toLocaleString();
      }
      status.textContent = "Up to date.";
    }
  } finally {
    button.disabled = false;
    document.getElementById("watchers-list").setAttribute("aria-busy", "false");
    document.getElementById("items-list").setAttribute("aria-busy", "false");
    refreshing = false;
  }
}

if (typeof document !== "undefined") {
  const start = () => {
    document.getElementById("refresh")?.addEventListener("click", () => void refresh());
    void refresh();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
