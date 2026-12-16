import {
  chromeNetErrorCode,
  leadingCode,
  usableCandidates,
  type BrowserTargetKey,
  type ErrorContext,
} from "@browserkit/protocol";
import { isKernelErrorCode } from "./kernel-errors.js";
import type { BrowserIdentity } from "./native-worker-identity.js";

export interface AxNode {
  nodeId?: string;
  parentId?: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: { name?: string; value?: { value?: unknown } }[];
  /** The frame document this node belongs to (already set for same-process frames). */
  frameId?: string;
  /** The OOPIF debugger session this node was read through. */
  sessionId?: string;
  /** This node is the iframe element that owns the frame with this id. */
  frameOwner?: string;
}

export interface AxRef {
  backendNodeId: number;
  documentEpoch?: number;
  role: string;
  name: string;
  /** `role::name::nth`: diagnostic label; refs themselves are never reused across reads. */
  signature?: string;
  /** The iframe session a frame-scoped ref acts through (Input and DOM are local to it). */
  sessionId?: string;
  frameId?: string;
}

export interface ScreenshotRef {
  target: BrowserTargetKey;
  epoch: number;
  viewport: { width: number; height: number };
  capturedAt: number;
  fingerprint: string;
  scrollX: number;
  scrollY: number;
}

export function safePage(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** One of Graft's own extension pages (home, chat, side panel): the agent drives it like any tab. */
export function graftUiPage(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "chrome-extension:" && url.hostname === chrome.runtime.id;
  } catch {
    return false;
  }
}

/**
 * A tab the agent can list, attach and act on: the web or Graft's own pages. about:blank stays out:
 * a fresh window's blank tab must not join the agent's tabs or count as the page the user is on.
 */
export function drivablePage(value: string): boolean {
  return safePage(value) || graftUiPage(value);
}

const RESTRICTED_SCHEME =
  /^(?:chrome|chrome-extension|edge|chrome-search|chrome-untrusted|devtools|view-source|file):/i;

/** A browser-internal, other-extension or local-file page the agent must never drive. */
export function restrictedPage(value: string): boolean {
  if (!value || drivablePage(value) || value === "about:blank") return false;
  if (graftUiPage(value)) return false;
  if (RESTRICTED_SCHEME.test(value)) return true;
  try {
    const parsed = new URL(value);
    if (RESTRICTED_SCHEME.test(parsed.protocol)) return true;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "chromewebstore.google.com" ||
      (host === "chrome.google.com" && /^\/webstore(?:\/|$)/i.test(parsed.pathname))
    );
  } catch {
    return false;
  }
}

/** Throws PROTECTED_UI when `value` is a browser-internal, foreign-extension or local page. */
export function assertNotRestricted(value: string | undefined): void {
  if (value && !drivablePage(value) && restrictedPage(value)) throw restrictedPageError(value);
}

export function restrictedPageDetail(value: string): string {
  return `restricted page (${value.slice(0, 200)}): Chrome's own pages, other extensions' pages and browser-internal surfaces cannot be read or driven by the agent; ask the user to make that change themselves`;
}

export function restrictedPageError(value: string): BrowserActionError {
  return new BrowserActionError("PROTECTED_UI", restrictedPageDetail(value));
}

/**
 * Refuses a URL the agent may not open. Chrome's own pages and other extensions' pages are
 * PROTECTED_UI, so the agent asks the user rather than retrying; anything else is INVALID_TARGET.
 */
export function assertOpenable(url: string): void {
  // Exactly about:blank may be opened (a blank tab to fill later); every other about: and file:
  // URL stays refused.
  if (url === "about:blank" || drivablePage(url)) return;
  if (restrictedPage(url)) throw new Error(`PROTECTED_UI: ${restrictedPageDetail(url)}`);
  if (/^file:/i.test(url)) throw new Error(FILE_URL_REFUSAL);
  throw new Error("INVALID_TARGET");
}

/** A file URL is never opened: the page would read the user's disk. Uploads go through the workspace. */
export const FILE_URL_REFUSAL =
  "URL_NOT_ALLOWED: file URLs can't be opened; put the file in the workspace (artifact(name, data)) and use page.upload";

export function textValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

export function booleanProperty(
  node: AxNode,
  name: "disabled" | "checked" | "focused" | "expanded" | "selected" | "pressed",
): {
  disabled?: boolean;
  checked?: boolean;
  focused?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
} {
  const value = node.properties?.find((item) => item.name === name)?.value?.value;
  return typeof value === "boolean"
    ? { [name]: value }
    : value === "true" || value === "false"
      ? { [name]: value === "true" }
      : {};
}

export function targetIdentity(target: BrowserTargetKey): string {
  return `${target.clientInstanceId}/${target.browserRunId}/${target.tabId}/${target.tabIncarnation}`;
}

/**
 * Snapshot ownership key. The debugger is shared per tab, but refs belong to the chat that read
 * them: without the chat id a second reader of the same tab retires the first chat's refs and the
 * next action is STALE_REF. A missing chat id is the legacy key, so callers without one behave as
 * before.
 */
export function snapshotKey(chatId: string | undefined, target: BrowserTargetKey): string {
  return chatId ? `${chatId}:${targetIdentity(target)}` : targetIdentity(target);
}

export function sameTarget(left: BrowserTargetKey, right: BrowserTargetKey): boolean {
  return targetIdentity(left) === targetIdentity(right);
}

export function sameIdentity(target: BrowserTargetKey, identity: BrowserIdentity): boolean {
  return (
    target.clientInstanceId === identity.clientInstanceId &&
    target.browserRunId === identity.browserRunId
  );
}

export function errorCode(error: unknown): string {
  const value = error instanceof Error ? error.message : "";
  // A message that leads with its code ("TARGET_BLOCKED: covered by …") is that code.
  const head = /^(?:Error: )*([A-Z_]+)(?::|$)/.exec(value)?.[1] ?? "";
  if (head === "EXTENSION_BLOCKED" || isKernelErrorCode(head)) return head;
  // A narrower code ("MODEL_FAILED: 403 …") stands for its shared one (NETWORK), never Chrome.
  const shared = leadingCode(value);
  if (shared && isKernelErrorCode(shared)) return shared;
  // Chrome's own net::ERR_* is the network's failure, not "Chrome refused the step": a proxy,
  // SOCKS tunnel or certificate that failed must say so, as the navigation event path does.
  const net = chromeNetErrorCode(value);
  if (net) return net;
  const lower = value.toLowerCase();
  if (lower.includes("detached while handling command")) return "TARGET_LOST";
  if (/different extension|cannot access a chrome(-extension|:\/\/)/.test(lower))
    return "PROTECTED_UI";
  if (/no tab with id|tab was closed|tab has been closed|no target with given id/.test(lower))
    return "TAB_DEAD";
  if (lower.includes("detached") || lower.includes("not attached")) return "DEBUGGER_DETACHED";
  if (lower.includes("debugger") || lower.includes("not permitted")) return "UNSUPPORTED";
  return "CHROME_ERROR";
}

export class BrowserActionError extends Error {
  readonly recovery?: ErrorContext;
  constructor(
    code: string,
    readonly detail: string,
    recovery?: ErrorContext,
  ) {
    super(code);
    if (recovery) this.recovery = recoveryContext(recovery);
  }
}

/**
 * The input was sent every way the engine knows and the field demonstrably did not keep it
 * (read back empty or different, with any native value restored). Distinct from INPUT_FAILED:
 * nothing landed, so inspecting and retrying is safe — this is never "may have applied".
 */
export class InputNotAppliedError extends BrowserActionError {
  constructor(detail: string) {
    super("INPUT_NOT_APPLIED", detail);
    this.name = "InputNotAppliedError";
  }
}

export function isInputNotApplied(error: unknown): boolean {
  return error instanceof InputNotAppliedError;
}
export function browserErrorDetail(error: unknown): string | undefined {
  return error instanceof BrowserActionError ? error.detail.slice(0, 2000) : undefined;
}

/** The name, selector and candidates a failure was thrown with, for its next call. */
export function browserErrorContext(error: unknown): ErrorContext | undefined {
  return error instanceof BrowserActionError ? error.recovery : undefined;
}

function recoveryContext(recovery: ErrorContext): ErrorContext {
  const candidates = usableCandidates(recovery.candidates);
  return {
    ...(recovery.target ? { target: recovery.target } : {}),
    ...(recovery.tabId !== undefined ? { tabId: recovery.tabId } : {}),
    ...(recovery.url ? { url: recovery.url } : {}),
    ...(recovery.query ? { query: recovery.query } : {}),
    ...(candidates.length ? { candidates } : {}),
  };
}
