// What went wrong, in the words the next attempt needs. A generic "TARGET_BLOCKED" made the agent
// guess whether the control moved, was covered at the point it aimed at, or was not editable at
// all. These builders keep the shared error codes the catalog knows and make their detail say the
// exact cause and the one way forward.
import { BrowserActionError } from "../native-browser-common.js";

/** The element never settled: an animation, a carousel or a scroll is still moving it. */
export function elementMovingError(): BrowserActionError {
  return new BrowserActionError(
    "ELEMENT_MOVING",
    "Element is moving: it did not settle at one point for the whole step (an animation, a carousel or a scroll is under way). Wait for it to stop, scroll it into view, then retry — or pass {force: true} to act where it is now.",
  );
}

/** Something covers the exact point a click would land on. */
export function obscuredAtPointError(what: string): BrowserActionError {
  return new BrowserActionError(
    "ELEMENT_OBSCURED",
    `Obscured at click point${what ? ` by ${what}` : ""}: the target is visible but the point a click lands on belongs to something else. Close that layer, scroll it away, or click inside it if that is what the step meant.`,
  );
}

/** Another element is in front of the target everywhere, not just at the click point. */
export function obscuredByElementError(cover: string): BrowserActionError {
  // Keep the cover's own detail — a dialog's name and its fields — and drop only its closing
  // advice, which this message gives better.
  const what = cover.split("; act inside it")[0]?.trim() || cover.trim() || "another element";
  return new BrowserActionError(
    "ELEMENT_OBSCURED",
    `Obscured by another element: ${what}. Act inside it (bu.state() lists its ids) or close it first; {force: true} skips this check.`,
  );
}

/** A text field that refuses typing, named precisely: readonly, aria-readonly, contenteditable. */
export function readOnlyError(
  reason: "readonly" | "aria-readonly" | "contenteditable-false",
): BrowserActionError {
  const why =
    reason === "readonly"
      ? "it is readonly"
      : reason === "aria-readonly"
        ? 'it is aria-readonly="true"'
        : 'it is contenteditable="false"';
  return new BrowserActionError(
    "TARGET_READONLY",
    `Field is read-only: ${why}, so typing goes nowhere. Click it once to turn it editable if the page allows edits, choose another field, or hand off to the user.`,
  );
}

/** A disabled control is waiting on something else on the page. */
export function disabledError(): BrowserActionError {
  return new BrowserActionError(
    "TARGET_DISABLED",
    "Control is disabled: fill or accept what it depends on first (a required field, a captcha, a previous step); a disabled control never receives a click.",
  );
}

export interface PageChangedOptions {
  /** Bounded fresh read-only delta snapshot embedded inside STALE_REF. */
  delta?: string | undefined;
  /** Detected drift detail (role_changed, unnamed_to_named, renamed, shifted_row). */
  drift?: { reason: string; detail?: string | undefined } | undefined;
}

const MAX_EMBEDDED_DELTA_CHARS = 600;

/** The page changed under a ref that was still in use (same code, clearer words + optional fresh delta). */
export function pageChangedError(ref?: string, options?: PageChangedOptions): BrowserActionError {
  const driftTag = options?.drift
    ? `, ${options.drift.reason}${options.drift.detail ? `: ${options.drift.detail}` : ""}`
    : "";
  const rawDelta = options?.delta?.trim();
  const deltaBlock = rawDelta
    ? `\nFresh delta (read-only):\n${rawDelta.slice(0, MAX_EMBEDDED_DELTA_CHARS)}`
    : "";
  return new BrowserActionError(
    "STALE_REF",
    `Element changed since last read${ref ? ` (${ref}${driftTag})` : ""}: the page re-rendered or navigated after that read, so its ids may name other nodes now. Call bu.state() again before retrying.${deltaBlock}`,
  );
}

/** A ref drifted (shifted row, renamed control, unnamed-to-named, or role change) before acting. */
export function refDriftError(
  ref: string,
  drift: { reason: string; detail?: string | undefined },
  delta?: string,
): BrowserActionError {
  return pageChangedError(ref, { drift, delta });
}

export interface EditabilityFacts {
  disabled?: boolean | undefined;
  readonly?: boolean | undefined;
  ariaReadonly?: boolean | undefined;
  contentEditable?: boolean | "inherit" | undefined;
  takesTyping?: boolean | undefined;
}

/**
 * Whether a control takes typing and, when it does not, which of the four reasons it is. The
 * engine reads this off the node's own attributes so the failure names the real one.
 */
export function editabilityOf(facts: EditabilityFacts): {
  editable: boolean;
  reason?: "disabled" | "readonly" | "aria-readonly" | "contenteditable-false" | "not-editable";
} {
  if (facts.disabled === true) return { editable: false, reason: "disabled" };
  if (facts.readonly === true) return { editable: false, reason: "readonly" };
  if (facts.ariaReadonly === true) return { editable: false, reason: "aria-readonly" };
  if (facts.contentEditable === false && facts.takesTyping === true)
    return { editable: false, reason: "contenteditable-false" };
  if (facts.takesTyping === false) return { editable: false, reason: "not-editable" };
  return { editable: true };
}

/** The failure for an editability mismatch: read-only gets its own code, everything else NOT_EDITABLE. */
export function notEditableError(
  reason: "disabled" | "readonly" | "aria-readonly" | "contenteditable-false" | "not-editable",
): BrowserActionError {
  if (reason === "disabled") return disabledError();
  if (reason === "not-editable")
    return new BrowserActionError(
      "NOT_EDITABLE",
      "Element does not take typing: it is not a text field (target the input beside it, or click it to open the editor it starts).",
    );
  return readOnlyError(reason);
}
