import { isRecord, lookupEnrichment, readPath } from "./xray-config.js";
import type {
  XrayEnrichmentSource,
  XrayEvaluateTarget,
  XrayExportFormat,
  XrayOverlayModel,
  XrayOverlaySettings,
  XrayPosition,
  XrayRecord,
  XrayRule,
} from "./xray-types.js";

function entityIdOf(row: unknown, rule: XrayRule): string | null {
  const selectors = rule.entity ? [rule.entity] : ["id", "_id", "key", "code", "slug", "name"];
  for (const selector of selectors) {
    const read = readPath(row, selector);
    if (!read.found) continue;
    const value = read.value;
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" || typeof value === "bigint") return String(value);
  }
  return null;
}

const ENVELOPE_KEYS = ["items", "data", "results", "rows", "records", "list"];

function rowsFromBody(body: unknown, rule: XrayRule): unknown[] {
  if (rule.rows) {
    const read = readPath(body, rule.rows);
    if (!read.found) return [];
    return Array.isArray(read.value) ? read.value : [read.value];
  }
  if (Array.isArray(body)) return body;
  if (isRecord(body)) {
    for (const key of ENVELOPE_KEYS) {
      const candidate = body[key];
      if (Array.isArray(candidate)) return candidate;
    }
  }
  return [body];
}

/**
 * Extract display records from one already-received JSON body. Fields that are
 * absent stay absent; nothing is filled in or guessed from other endpoints.
 */
export function extractXrayRecords(
  options: {
    body: unknown;
    url: string;
    requestId: string;
    status?: number | null;
    receivedAt?: string;
    enrichment?: XrayEnrichmentSource;
  },
  rule: XrayRule,
): XrayRecord[] {
  const records: XrayRecord[] = [];
  for (const row of rowsFromBody(options.body, rule)) {
    if (!isRecord(row)) continue;
    const fields: Record<string, unknown> = {};
    for (const field of rule.fields) {
      const read = readPath(row, field.path);
      if (!read.found) continue;
      fields[field.label] = read.value;
    }
    if (Object.keys(fields).length === 0) continue;
    const entityId = entityIdOf(row, rule);
    const enrichment = entityId
      ? lookupEnrichment(options.enrichment, entityId, rule)
      : { tags: [], extras: {} };
    records.push({
      ruleId: rule.id,
      url: options.url,
      requestId: options.requestId,
      status: options.status ?? null,
      receivedAt: options.receivedAt ?? new Date().toISOString(),
      entityId,
      fields,
      tags: enrichment.tags,
      enrichment: enrichment.extras,
    });
  }
  return records;
}

function displayValue(value: unknown): string {
  let text: string;
  if (value === null) text = "null";
  else if (value === undefined) text = "undefined";
  else if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
    if (text === undefined) text = String(value);
  }
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export function buildOverlayModel(
  records: XrayRecord[],
  settings: Partial<XrayOverlaySettings> = {},
): XrayOverlayModel {
  const maxRows = settings.maxRows === undefined ? 8 : Math.max(1, Math.min(50, settings.maxRows));
  const rows = records.slice(-maxRows).map((record) => ({
    ruleId: record.ruleId,
    entityId: record.entityId,
    url: record.url,
    fields: Object.entries(record.fields).map(([label, value]) => ({
      label,
      value: displayValue(value),
    })),
    tags: record.tags.slice(0, 8),
    status: record.status,
    receivedAt: record.receivedAt,
  }));
  return {
    title: settings.title ?? "X-Ray",
    position: settings.position ?? "top-right",
    rows,
    total: records.length,
    generatedAt: new Date().toISOString(),
  };
}

const OVERLAY_CSS = [
  ":host { all: initial; }",
  "* { box-sizing: border-box; }",
  ".panel { width: 320px; max-height: 60vh; overflow: hidden; border: 1px solid #2b3648; border-radius: 10px;",
  "  background: #0d1117; color: #e6edf3; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;",
  "  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45); }",
  ".head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #161b22;",
  "  border-bottom: 1px solid #2b3648; user-select: none; }",
  ".title { flex: 1; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; font-size: 11px; }",
  ".count { color: #8b949e; font-size: 10px; }",
  ".toggle { all: unset; cursor: pointer; padding: 0 6px; color: #8b949e; font-size: 14px; line-height: 1; }",
  ".toggle:hover { color: #e6edf3; }",
  ".body { max-height: calc(60vh - 38px); overflow-y: auto; padding: 6px; }",
  ".row { padding: 7px 8px; border: 1px solid #21262d; border-radius: 8px; margin-bottom: 6px; background: #111820; }",
  ".row:last-child { margin-bottom: 0; }",
  ".rowhead { display: flex; align-items: baseline; gap: 6px; margin-bottom: 4px; }",
  ".entity { color: #58a6ff; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
  ".status { color: #8b949e; font-size: 10px; }",
  ".tags { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }",
  ".tag { background: #1f6feb33; border: 1px solid #1f6feb66; color: #79c0ff; border-radius: 999px;",
  "  padding: 0 6px; font-size: 10px; }",
  ".fields { display: grid; grid-template-columns: minmax(70px, auto) 1fr; gap: 2px 8px; }",
  ".k { color: #8b949e; overflow: hidden; text-overflow: ellipsis; }",
  ".v { color: #e6edf3; overflow-wrap: anywhere; }",
  ".empty { color: #8b949e; padding: 10px; text-align: center; }",
].join("\n");

const POSITION_CSS: Record<XrayPosition, string> = {
  "top-left": "top: 16px; left: 16px;",
  "top-right": "top: 16px; right: 16px;",
  "bottom-left": "bottom: 16px; left: 16px;",
  "bottom-right": "bottom: 16px; right: 16px;",
};

function scriptJson(value: unknown): string {
  const text = JSON.stringify(value) ?? "null";
  return text
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Build the injectable overlay script. It creates one isolated Shadow DOM host
 * marked `data-graft-xray`, renders display-only rows, and exposes
 * `window.__graftXray.toggle()` / `.destroy()`.
 */
function overlayScriptRuntime(): string {
  return `  const renderRow = (row) => {
    const item = document.createElement("article");
    item.className = "row";
    item.setAttribute(ATTR, "row");
    item.title = row.url;
    const rowHead = document.createElement("div");
    rowHead.className = "rowhead";
    const entity = document.createElement("span");
    entity.className = "entity";
    entity.textContent = row.entityId == null ? "row" : row.entityId;
    const status = document.createElement("span");
    status.className = "status";
    status.textContent = (row.ruleId || "") + (row.status == null ? "" : " \\u00b7 " + row.status);
    rowHead.appendChild(entity);
    rowHead.appendChild(status);
    item.appendChild(rowHead);
    if (row.tags && row.tags.length > 0) {
      const tags = document.createElement("div");
      tags.className = "tags";
      for (const value of row.tags) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.setAttribute(ATTR, "tag");
        tag.textContent = value;
        tags.appendChild(tag);
      }
      item.appendChild(tags);
    }
    const fields = document.createElement("div");
    fields.className = "fields";
    for (const field of row.fields || []) {
      const name = document.createElement("span");
      name.className = "k";
      name.textContent = field.label;
      const value = document.createElement("span");
      value.className = "v";
      value.textContent = field.value;
      fields.appendChild(name);
      fields.appendChild(value);
    }
    item.appendChild(fields);
    return item;
  };
  const render = (next) => {
    current = next || current;
    title.textContent = current.title || "X-Ray";
    count.textContent = String((current.rows || []).length) + " / " + String(current.total || 0);
    body.textContent = "";
    if (!current.rows || current.rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.setAttribute(ATTR, "empty");
      empty.textContent = "No matching responses yet";
      body.appendChild(empty);
      return;
    }
    for (const row of current.rows) body.appendChild(renderRow(row));
  };
  const setCollapsed = (value) => {
    collapsed = value === true;
    body.style.display = collapsed ? "none" : "block";
    toggle.textContent = collapsed ? "+" : "\\u2212";
    toggle.setAttribute("aria-expanded", String(!collapsed));
  };
  toggle.addEventListener("click", () => setCollapsed(!collapsed));
  head.appendChild(title);
  head.appendChild(count);
  head.appendChild(toggle);
  panel.appendChild(head);
  panel.appendChild(body);
  root.appendChild(style);
  root.appendChild(panel);
  document.documentElement.appendChild(host);
  render(MODEL);
  setCollapsed(false);
  window.__graftXray = {
    model: current,
    update(next) { render(next); return current.rows.length; },
    toggle(force) { setCollapsed(typeof force === "boolean" ? force : !collapsed); return collapsed; },
    destroy() {
      if (host.parentNode) host.parentNode.removeChild(host);
      try { delete window.__graftXray; } catch (_error) {}
    },
  };
  return { rows: current.rows.length, title: current.title };
`;
}

export function buildOverlayScript(model: XrayOverlayModel): string {
  const css = scriptJson(OVERLAY_CSS);
  const position = POSITION_CSS[model.position] ?? POSITION_CSS["top-right"];
  const head = `(() => {
  "use strict";
  const ATTR = "data-graft-xray";
  const MODEL = ${scriptJson(model)};
  const existing = document.querySelector('[' + ATTR + '="host"]');
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  const host = document.createElement("div");
  host.setAttribute(ATTR, "host");
  host.setAttribute("data-graft-xray-host", "overlay");
  host.style.cssText = "all: initial; position: fixed; z-index: 2147483647; ${position}";
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = ${css};
  const panel = document.createElement("section");
  panel.setAttribute(ATTR, "panel");
  panel.setAttribute("role", "complementary");
  panel.setAttribute("aria-label", MODEL.title);
  const head = document.createElement("header");
  head.className = "head";
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = MODEL.title;
  const count = document.createElement("span");
  count.className = "count";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "toggle";
  toggle.setAttribute(ATTR, "toggle");
  toggle.title = "Collapse or expand the x-ray panel";
  const body = document.createElement("div");
  body.className = "body";
  body.setAttribute(ATTR, "body");
  let current = MODEL;
  let collapsed = false;
`;
  return `${head}${overlayScriptRuntime()}})()`;
}

export async function applyXrayOverlay(
  target: XrayEvaluateTarget,
  records: XrayRecord[],
  settings: Partial<XrayOverlaySettings> = {},
): Promise<unknown> {
  return target.evaluate(buildOverlayScript(buildOverlayModel(records, settings)));
}

export async function removeXrayOverlay(target: XrayEvaluateTarget): Promise<void> {
  await target.evaluate(
    "(() => { if (window.__graftXray && typeof window.__graftXray.destroy === 'function') window.__graftXray.destroy(); return true; })()",
  );
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function recordsToCsv(records: readonly XrayRecord[]): string {
  const header = [
    "ruleId",
    "url",
    "requestId",
    "status",
    "receivedAt",
    "entityId",
    "tags",
    "fields",
  ];
  const lines = [header.join(",")];
  for (const record of records) {
    lines.push(
      [
        record.ruleId,
        record.url,
        record.requestId,
        record.status === null ? "" : String(record.status),
        record.receivedAt,
        record.entityId ?? "",
        record.tags.join(";"),
        JSON.stringify(record.fields),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Export extracted records as JSON, newline-delimited JSON, or CSV. */
export function exportXrayRecords(
  records: readonly XrayRecord[],
  format: XrayExportFormat = "json",
): string {
  if (format === "json") return `${JSON.stringify(records, null, 2)}\n`;
  if (format === "ndjson") {
    return records.length === 0
      ? ""
      : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  }
  return recordsToCsv(records);
}
