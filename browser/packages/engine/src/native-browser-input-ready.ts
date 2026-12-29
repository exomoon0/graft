import { BrowserActionError, type AxRef } from "./native-browser-common.js";
import type { BrowserElementTarget } from "@browserkit/protocol";
import { nodeState, onNode } from "./native-browser-dom.js";
import { coveringElement, hitPoint, scrollNearest } from "./native-browser-input-page.js";
import { settleScrollFrames, syncOopifHitTest } from "./scroll-settle.js";
import { pageStillChanging } from "./native-browser-navigation.js";
import { snapshotRefs } from "./native-browser-observation.js";
import { hiddenTargetError } from "./native-browser-reveal.js";
import {
  disabledError,
  elementMovingError,
  editabilityOf,
  notEditableError,
  obscuredAtPointError,
  obscuredByElementError,
  pageChangedError,
} from "./observe/actionability-errors.js";
import {
  foreignLoginHost,
  foreignLoginMessage,
  loginFormOfNode,
} from "./native-browser-profile.js";
import { send } from "./cdp/send.js";

// Getting an element ready for input: the point a click or fill uses, and the retry rules that
// keep every attempt inside the step's one deadline.
export interface Point {
  x: number;
  y: number;
  activate?: boolean;
}
export async function actionablePoint(
  debuggee: chrome.debugger.Debuggee,
  id: number,
  editable = false,
  force = false,
  deadline?: number,
): Promise<Point> {
  await send(
    debuggee,
    "DOM.scrollIntoViewIfNeeded",
    { backendNodeId: id },
    {
      label: "actionablePoint",
    },
  );
  await onNode(debuggee, id, scrollNearest).catch(() => undefined);
  await settleScrollFrames(debuggee);
  if (debuggee.targetId || (debuggee as { sessionId?: string }).sessionId) {
    await syncOopifHitTest(debuggee);
  }
  const state = await onNode<{
    visible: boolean;
    enabled: boolean;
    editable: boolean;
    file: boolean;
    textEntry?: boolean;
    disabled?: boolean;
    readonly?: boolean;
    ariaReadonly?: boolean;
    contentEditable?: boolean | "inherit";
  }>(debuggee, id, nodeState);
  // Before any pointer event: a click here would open the OS file dialog.
  if (state.file) throw new Error("FILE_INPUT");
  if (!state.visible) throw await hiddenTargetError(debuggee, id);
  if (!state.enabled) throw disabledError();
  if (editable && !state.editable) {
    const facts = editabilityOf({
      disabled: state.disabled === true,
      readonly: state.readonly === true,
      ariaReadonly: state.ariaReadonly === true,
      contentEditable: state.contentEditable ?? "inherit",
      takesTyping: state.textEntry,
    });
    throw notEditableError(facts.reason ?? "not-editable");
  }
  // A fill focuses the control programmatically, so it needs no stable click point; it still
  // checks once that nothing covers the control, which is the only part of the pointer test a
  // fill needs. The 50 ms stability loop stays for clicks.
  // Only a text-entry control is hit-tested; a select takes its value directly, and
  // {force: true} skips the cover check (visible, enabled and editable still hold).
  if (editable) {
    const point = await onNode<Point & { hit: boolean }>(debuggee, id, hitPoint);
    if (!point.hit && state.textEntry !== false && !force) {
      const cover = await onNode<string>(debuggee, id, coveringElement).catch(() => "");
      throw new BrowserActionError("TARGET_BLOCKED", coveredFieldMessage(cover));
    }
    return { x: point.x, y: point.y };
  }
  let prior: Point | undefined;
  let unhit = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await onNode<Point & { hit: boolean; blockedBy?: string }>(
      debuggee,
      id,
      hitPoint,
    );
    const stable = prior && Math.abs(current.x - prior.x) < 1 && Math.abs(current.y - prior.y) < 1;
    if (stable && current.hit)
      return { x: current.x, y: current.y, ...(current.activate ? { activate: true } : {}) };
    // A point that has not moved but is not the target: something steady is in front of it.
    if (stable && !current.hit) unhit++;
    else unhit = 0;
    prior = current;
    if (unhit >= 3) break;
    if (deadline !== undefined && Date.now() >= deadline) break;
    const wait = deadline !== undefined ? Math.min(50, Math.max(0, deadline - Date.now())) : 50;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  const cleared = await waitOutBlankCover(debuggee, id, deadline);
  if (cleared) return cleared;
  const cover = await onNode<string>(debuggee, id, coveringElement).catch(() => "");
  const blockedBy = await onNode<{ hit: boolean; blockedBy?: string }>(debuggee, id, hitPoint)
    .then((point) => point.blockedBy)
    .catch(() => undefined);
  if (blockedBy) throw obscuredAtPointError(blockedBy);
  if (cover) throw obscuredByElementError(cover);
  // It never settled at one point: an animation, a carousel or a scroll is moving it.
  throw elementMovingError();
}

/** A cover with no name: a backdrop or loading screen that a page drops a moment later. */
export function blankCover(cover: string): boolean {
  return cover.startsWith("covered by an unnamed");
}

/**
 * A nameless layer over the target (a fading backdrop, a loading screen) usually goes on its own:
 * keep checking until the step's deadline instead of failing after half a second.
 */
async function waitOutBlankCover(
  debuggee: chrome.debugger.Debuggee,
  id: number,
  deadline = Date.now() + DEFAULT_STEP_MS,
): Promise<Point | undefined> {
  const cover = await onNode<string>(debuggee, id, coveringElement).catch(() => "");
  if (!blankCover(cover)) return undefined;
  const until = Math.min(deadline, Date.now() + 2_500);
  while (Date.now() + 150 < until) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const point = await onNode<Point & { hit: boolean }>(debuggee, id, hitPoint);
    if (point.hit) return { x: point.x, y: point.y, ...(point.activate ? { activate: true } : {}) };
  }
  return undefined;
}
/** "Can't reach the field: covered by dialog "Cookies". Close it first, or pass {force: true}." */
export function coveredFieldMessage(cover: string): string {
  const what = cover.split("; ")[0]?.trim() || "another element";
  return `Can't reach the field: ${what}. Close it first, or pass {force: true}.`;
}

/** A step's time budget when it names none: one deadline for every retry inside it. */
export const DEFAULT_STEP_MS = 5_000;

/** The ref's recorded role and name, as a locator, when the ref itself went stale. */
export function relocateRef(
  element: BrowserElementTarget,
  error: unknown,
): BrowserElementTarget | undefined {
  if (element.kind !== "ref" || !(error instanceof Error)) return undefined;
  if (error.message !== "STALE_REF") return undefined;
  const prior = snapshotRefs(element.snapshotId)?.get(element.ref);
  if (!prior?.role || !prior.name) return undefined;
  return { kind: "locator", role: prior.role, name: prior.name, exact: true };
}

// A missing target is retried only while the page is still changing, abandoned after 500 ms
// quiet, and never past the step's deadline.
export async function holdMissingTarget(
  debuggee: chrome.debugger.Debuggee,
  error: unknown,
  clock: { deadline: number; quietSince: number; seen: number | undefined },
  changing: typeof pageStillChanging = pageStillChanging,
): Promise<boolean> {
  if (!(error instanceof Error) || error.message !== "TARGET_NOT_FOUND") return false;
  const moving = await changing(debuggee, clock.seen);
  clock.seen = moving.changes;
  if (moving.active) clock.quietSince = Date.now();
  const quiet = Date.now() - clock.quietSince >= 500;
  const capped = Date.now() >= clock.deadline;
  if (quiet || capped) throw error;
  await new Promise((resolve) => setTimeout(resolve, 50));
  return true;
}

export function retryablePreparation(error: Error, element: BrowserElementTarget): boolean {
  // A cover (a toast, a fading backdrop, a banner that is closing) clears on its own far more
  // often than it stays: retrying preparation is what "the press waits for the button" means.
  if (
    ["TARGET_NOT_FOUND", "TARGET_HIDDEN", "TARGET_BLOCKED", "ELEMENT_OBSCURED"].includes(
      error.message,
    )
  )
    return true;
  return (
    element.kind !== "ref" &&
    (error.message === "STALE_REF" ||
      /could not find node|no node with|context.*destroyed|cannot find context/i.test(
        error.message,
      ))
  );
}

export function normalizePreparationError(error: unknown): unknown {
  if (
    error instanceof Error &&
    /could not find node|no node with|context.*destroyed|cannot find context/i.test(error.message)
  )
    return new Error("STALE_REF");
  return error;
}

export async function refuseForeignLoginForm(
  frame: chrome.debugger.Debuggee,
  backendNodeId: number,
): Promise<void> {
  const form = await onNode<{ page: string; action: string | null } | null>(
    frame,
    backendNodeId,
    loginFormOfNode,
  ).catch(() => null);
  const host = form ? foreignLoginHost(form.page, form.action) : null;
  if (host) throw new BrowserActionError("FOREIGN_FORM", foreignLoginMessage(host));
}
