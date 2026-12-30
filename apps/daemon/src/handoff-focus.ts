// Focused hand-off primitives: adaptive widget crop (presentation only), separate input scoping,
// exact coordinate mapping across crop/pan/zoom, CDP target probing, and explicit outcomes.
// Timeout, closing the viewer, revoking, or tapping Done NEVER implies approval.

export interface HandoffRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type HandoffInputMode = "numeric" | "text" | "none";
export type HandoffInputScope = "crop" | "page";

export interface HandoffFocusSpec {
  /** CSS selector of the target/challenge/2FA/approval widget to crop around (presentation only). */
  selector?: string;
  /** Explicit target bounding box in CSS pixels (alternative to selector). */
  rect?: HandoffRect;
  /** Extra padding around the target box in CSS pixels (default 24, clamped 0..240). */
  padding?: number;
  /** Optional hint for the viewer's on-screen keypad (auto-detected when a PIN/OTP input is active). */
  inputMode?: HandoffInputMode;
  /** Optional auto-close delay in ms after clicking Done (e.g. 3000; 0 disables). */
  autoCloseMs?: number;
  /** Separate input scoping: "crop" blocks pointer/touch outside the crop box even when expanded. */
  inputScope?: HandoffInputScope;
  /** Optional short label shown in the viewer pill (never secrets or tokens). */
  label?: string;
}

export interface HandoffResolvedFocus {
  rect: HandoffRect;
  crop: HandoffRect;
  inputScope: HandoffInputScope;
  inputMode: HandoffInputMode;
  autoCloseMs: number;
  label?: string;
}

export interface HandoffViewState {
  expanded?: boolean;
  zoom?: number;
  panX?: number;
  panY?: number;
}

export type HandoffOutcomeReason =
  | "done"
  | "handback"
  | "timeout"
  | "closed"
  | "revoked"
  | "cancelled";

export interface HandoffOutcome {
  id: string;
  reason: HandoffOutcomeReason;
  /** Always true: timeout, closing the viewer, revoking, cancelling, or tapping Done NEVER implies approval. */
  verificationRequired: true;
  /** Always false: the waiting agent must re-verify actual page state. */
  approved: false;
  at: number;
  /** Monotonic outcome sequence assigned when this terminal transition locks. */
  revision?: number;
}

export const DEFAULT_FOCUS_PADDING = 24;
export const MAX_FOCUS_PADDING = 240;
export const MIN_CROP_SIZE = 48;
export const MAX_AUTO_CLOSE_MS = 10_000;
export const DEFAULT_DONE_AUTO_CLOSE_MS = 3_000;
const MAX_SELECTOR_LENGTH = 512;
const MAX_LABEL_LENGTH = 80;
const MAX_ZOOM = 8;

const FOCUS_KEYS = new Set([
  "selector",
  "rect",
  "padding",
  "inputMode",
  "autoCloseMs",
  "inputScope",
  "label",
]);
const RECT_KEYS = new Set(["x", "y", "width", "height"]);
const INPUT_MODES = new Set<HandoffInputMode>(["numeric", "text", "none"]);
const INPUT_SCOPES = new Set<HandoffInputScope>(["crop", "page"]);

function invalid(detail: string): Error {
  return new Error(`INVALID_INPUT: browser.handoff focus ${detail}`);
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validateRect(raw: unknown): HandoffRect {
  const rect = recordOf(raw);
  if (!rect) throw invalid("rect must be an object with x, y, width, height");
  for (const key of Object.keys(rect))
    if (!RECT_KEYS.has(key)) throw invalid(`rect does not accept key ${key}`);
  const x = finiteNumber(rect.x);
  const y = finiteNumber(rect.y);
  const width = finiteNumber(rect.width);
  const height = finiteNumber(rect.height);
  if (x === undefined || y === undefined || !width || width <= 0 || !height || height <= 0)
    throw invalid("rect requires finite x, y and positive width, height");
  return { x, y, width, height };
}

function optionalBoundedNumber(value: unknown, max: number, label: string): number | undefined {
  if (value === undefined) return undefined;
  const num = finiteNumber(value);
  if (num === undefined || num < 0 || num > max)
    throw invalid(`${label} must be between 0 and ${max}`);
  return Math.round(num);
}

function optionalEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  label: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value as T))
    throw invalid(`${label} must be ${[...allowed].join(", ")}`);
  return value as T;
}

function optionalTrimmed(value: unknown, max: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw invalid(`${label} must be a non-empty string up to ${max} chars`);
  return value.trim();
}

function buildFocusSpec(record: Record<string, unknown>): HandoffFocusSpec {
  const fields: [string, unknown][] = [
    ["selector", optionalTrimmed(record.selector, MAX_SELECTOR_LENGTH, "selector")],
    ["rect", record.rect !== undefined ? validateRect(record.rect) : undefined],
    ["padding", optionalBoundedNumber(record.padding, MAX_FOCUS_PADDING, "padding")],
    ["inputMode", optionalEnum(record.inputMode, INPUT_MODES, "inputMode")],
    ["inputScope", optionalEnum(record.inputScope, INPUT_SCOPES, "inputScope")],
    ["autoCloseMs", optionalBoundedNumber(record.autoCloseMs, MAX_AUTO_CLOSE_MS, "autoCloseMs")],
    ["label", optionalTrimmed(record.label, MAX_LABEL_LENGTH, "label")],
  ];
  const out: Record<string, unknown> = {};
  for (const [key, value] of fields) if (value !== undefined) out[key] = value;
  return out as HandoffFocusSpec;
}

/** Validates optional focus configuration from CLI, MCP, browser.handoff(), or core socket. */
export function validateFocusSpec(raw: unknown): HandoffFocusSpec | undefined {
  if (raw === undefined) return undefined;
  const record = recordOf(raw);
  if (!record) throw invalid("must be an object");
  for (const key of Object.keys(record))
    if (!FOCUS_KEYS.has(key)) throw invalid(`does not accept option ${key}`);
  return buildFocusSpec(record);
}

/** Expands a target bounding box by padding and clamps it cleanly to the viewport bounds. */
export function computeFocusCrop(
  rect: HandoffRect,
  viewport: { width: number; height: number },
  padding: number = DEFAULT_FOCUS_PADDING,
): HandoffRect {
  const vw = Math.max(1, Math.round(viewport.width));
  const vh = Math.max(1, Math.round(viewport.height));
  const pad = Number.isFinite(padding)
    ? Math.min(MAX_FOCUS_PADDING, Math.max(0, Math.round(padding)))
    : DEFAULT_FOCUS_PADDING;
  const minW = Math.min(MIN_CROP_SIZE, vw);
  const minH = Math.min(MIN_CROP_SIZE, vh);
  let left = Math.floor(rect.x - pad);
  let top = Math.floor(rect.y - pad);
  let right = Math.ceil(rect.x + rect.width + pad);
  let bottom = Math.ceil(rect.y + rect.height + pad);
  left = Math.max(0, Math.min(vw - 1, left));
  top = Math.max(0, Math.min(vh - 1, top));
  right = Math.max(left + 1, Math.min(vw, right));
  bottom = Math.max(top + 1, Math.min(vh, bottom));
  let width = right - left;
  let height = bottom - top;
  if (width < minW) {
    width = minW;
    if (left + width > vw) left = Math.max(0, vw - width);
  }
  if (height < minH) {
    height = minH;
    if (top + height > vh) top = Math.max(0, vh - height);
  }
  return { x: left, y: top, width, height };
}

/** Extracts optional presentation view state (expanded/zoom/pan) from a viewer message. */
export function extractViewState(candidate: unknown): HandoffViewState | undefined {
  const root = recordOf(candidate);
  const view = recordOf(root?.view);
  if (!view) return undefined;
  const out: HandoffViewState = {};
  if (typeof view.expanded === "boolean") out.expanded = view.expanded;
  if (typeof view.zoom === "number" && Number.isFinite(view.zoom))
    out.zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom));
  if (typeof view.panX === "number" && Number.isFinite(view.panX))
    out.panX = Math.min(1, Math.max(0, view.panX));
  if (typeof view.panY === "number" && Number.isFinite(view.panY))
    out.panY = Math.min(1, Math.max(0, view.panY));
  return out;
}

/**
 * Exact coordinate mapping from displayed-frame fractions (0..1) into CSS viewport pixels,
 * accounting for active crop (unless expanded), zoom, and normalized pan offset.
 */
function normalizedPan(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? clamp01(value) : 0.5;
}

function normalizedZoom(value: number | undefined): number {
  return value && Number.isFinite(value) ? Math.min(MAX_ZOOM, Math.max(1, value)) : 1;
}

export function mapCropFractionToCss(
  fx: number,
  fy: number,
  viewport: { width: number; height: number },
  crop?: HandoffRect,
  view?: HandoffViewState,
): { x: number; y: number } {
  const cssW = Math.max(1, viewport.width);
  const cssH = Math.max(1, viewport.height);
  const region: HandoffRect =
    crop && !view?.expanded ? crop : { x: 0, y: 0, width: cssW, height: cssH };
  const zoom = normalizedZoom(view?.zoom);
  const panX = normalizedPan(view?.panX);
  const panY = normalizedPan(view?.panY);
  const visibleW = region.width / zoom;
  const visibleH = region.height / zoom;
  const originX = region.x + panX * (region.width - visibleW);
  const originY = region.y + panY * (region.height - visibleH);
  const x = Math.round(originX + clamp01(fx) * visibleW);
  const y = Math.round(originY + clamp01(fy) * visibleH);
  return {
    x: Math.min(Math.round(cssW), Math.max(0, x)),
    y: Math.min(Math.round(cssH), Math.max(0, y)),
  };
}

/** Checks whether a CSS coordinate falls within the server-enforced input scope box. */
export function isPointInScope(x: number, y: number, scopeRect: HandoffRect): boolean {
  return (
    x >= scopeRect.x &&
    x <= scopeRect.x + scopeRect.width &&
    y >= scopeRect.y &&
    y <= scopeRect.y + scopeRect.height
  );
}

/** Resolves effective input scope independently from the visual crop presentation toggle. */
export function resolveInputScope(
  spec: HandoffFocusSpec | undefined,
  hasCrop: boolean,
): HandoffInputScope {
  if (!hasCrop) return "page";
  return spec?.inputScope ?? "crop";
}

/** Always marks verificationRequired=true and approved=false. */
export function makeHandoffOutcome(
  id: string,
  reason: HandoffOutcomeReason,
  at: number,
  revision?: number,
): HandoffOutcome {
  return {
    id,
    reason,
    verificationRequired: true,
    approved: false,
    at,
    ...(revision !== undefined ? { revision } : {}),
  };
}

export function isDoneMessage(candidate: unknown): boolean {
  return recordOf(candidate)?.type === "done";
}

export function isRevokeMessage(candidate: unknown): boolean {
  return recordOf(candidate)?.type === "revoke";
}

export function isCancelMessage(candidate: unknown): boolean {
  return recordOf(candidate)?.type === "cancel";
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function probeExpression(selector: string | undefined): string {
  const selJson = JSON.stringify(selector ?? "");
  return `(() => {
    const sel = ${selJson};
    const el = sel ? document.querySelector(sel) : null;
    const isNumeric = (node) => {
      if (!node || typeof node.getAttribute !== "function") return false;
      const im = (node.getAttribute("inputmode") || "").toLowerCase();
      const ac = (node.getAttribute("autocomplete") || "").toLowerCase();
      const type = (node.getAttribute("type") || "").toLowerCase();
      const id = ((node.getAttribute("name") || "") + " " + (node.getAttribute("id") || "")).toLowerCase();
      return im === "numeric" || im === "decimal" || ac === "one-time-code" || type === "tel" || /\\b(otp|pin|totp|2fa|mfa|passcode|code)\\b/.test(id);
    };
    const active = document.activeElement;
    let numeric = isNumeric(active);
    if (!numeric && el && typeof el.querySelector === "function") {
      numeric = isNumeric(el) || Boolean(el.querySelector('input[inputmode="numeric"],input[autocomplete="one-time-code"],input[type="tel"],input[name*="otp" i],input[name*="pin" i],input[name*="totp" i],input[id*="otp" i],input[id*="pin" i]'));
    }
    if (!el) return { rect: null, numeric };
    const r = el.getBoundingClientRect();
    if (!(r && r.width > 0 && r.height > 0)) return { rect: null, numeric };
    return { rect: { x: r.left, y: r.top, width: r.width, height: r.height }, numeric };
  })()`;
}

/**
 * Best-effort read-only probe of the target widget bounding box and PIN/OTP keypad hint.
 * Returns undefined if no rect is supplied and no selector matches.
 */
async function evaluateFocusProbe(
  commandFn: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  selector: string | undefined,
): Promise<{ rect?: HandoffRect; numeric: boolean }> {
  try {
    const response = (await commandFn("Runtime.evaluate", {
      expression: probeExpression(selector),
      returnByValue: true,
    })) as { result?: { value?: { rect?: HandoffRect | null; numeric?: boolean } } } | undefined;
    const value = response?.result?.value;
    const rect =
      value?.rect && value.rect.width > 0 && value.rect.height > 0 ? value.rect : undefined;
    return { ...(rect ? { rect } : {}), numeric: Boolean(value?.numeric) };
  } catch {
    return { numeric: false };
  }
}

export async function probeFocusTargetCdp(
  commandFn: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  spec: HandoffFocusSpec | undefined,
  viewport: { width: number; height: number },
): Promise<HandoffResolvedFocus | undefined> {
  if (!spec) return undefined;
  const needsProbe = !spec.rect || !spec.inputMode;
  const probed = needsProbe
    ? await evaluateFocusProbe(commandFn, spec.selector)
    : { numeric: false };
  const rect = spec.rect ?? probed.rect;
  if (!rect) return undefined;
  const inputMode: HandoffInputMode = spec.inputMode ?? (probed.numeric ? "numeric" : "text");
  return {
    rect,
    crop: computeFocusCrop(rect, viewport, spec.padding ?? DEFAULT_FOCUS_PADDING),
    inputScope: resolveInputScope(spec, true),
    inputMode,
    autoCloseMs: spec.autoCloseMs ?? 0,
    ...(spec.label ? { label: spec.label } : {}),
  };
}
