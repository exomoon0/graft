// Honest input semantics: what `type` escaped text means, whether a field's live value matches
// what was typed, and what a checkbox helper should do from a known boolean state.
import { BrowserActionError } from "./native-browser-common.js";

/**
 * Decodes the escapes a `type` call accepts with {escapes: true} / --escapes: \n, \t, \r and \\.
 * Unknown escapes stay as written. A doubled backslash stays one literal backslash, so `\\n`
 * types backslash + n rather than a newline.
 */
export function decodeTypeEscapes(text: string): string {
  return String(text ?? "").replace(/\\([ntr\\])/g, (_, code: string) => {
    if (code === "n") return "\n";
    if (code === "t") return "\t";
    if (code === "r") return "\r";
    return "\\";
  });
}

/** The value a `type`/fill step means after its escape option. */
export function typedText(value: string, escapes?: boolean): string {
  return escapes === true ? decodeTypeEscapes(value) : String(value ?? "");
}

/** Line-ending- and trailing-space-tolerant comparison for a field's read-back value. */
export function normalizeReadback(value: string): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ");
}

export function readbackMatches(expected: string, actual: string | undefined): boolean {
  if (actual === undefined) return false;
  return (
    actual === expected ||
    normalizeReadback(actual) === normalizeReadback(expected) ||
    normalizeReadback(actual).trim() === normalizeReadback(expected).trim()
  );
}

/**
 * The failure for typed text that did not stick. Names both values and the opt-out so the agent
 * can inspect the field or skip verification for a site that rewrites its own values.
 */
export function readbackMismatchError(
  expected: string,
  actual: string | undefined,
): BrowserActionError {
  const show = (value: string | undefined) =>
    value === undefined ? "(unreadable)" : JSON.stringify(value.slice(0, 120));
  return new BrowserActionError(
    "INPUT_NOT_APPLIED",
    `Typed value did not stay in the field: it read back ${show(actual)} instead of ${show(expected)}. Some keystrokes were dropped or reformatted; inspect the field before retrying, or pass {verify: false} to skip the read-back check.`,
  );
}

export type CheckboxStep = "already" | "click" | "unknown";

/**
 * The action an idempotent check(value: true) or uncheck(value: false) takes from the control's
 * known boolean state. A missing or non-boolean state is never turned into a blind click.
 */
export function checkboxStep(current: boolean | undefined, want: boolean): CheckboxStep {
  if (typeof current !== "boolean") return "unknown";
  return current === want ? "already" : "click";
}

/** The failure when a checkbox helper is used on a control without a boolean checked state. */
export function notCheckboxError(label: string): BrowserActionError {
  return new BrowserActionError(
    "INVALID_TARGET",
    `check()/uncheck() need a checkbox, radio or switch with a boolean checked state${label ? ` (${label})` : ""}: this control has none, so nothing was clicked; use click() or fill() for other controls.`,
  );
}

/** The failure when a checkbox click did not produce the requested state. */
export function checkboxUnchangedError(
  label: string,
  want: boolean,
  actual: boolean | undefined,
): BrowserActionError {
  const state = actual === undefined ? "unknown" : actual ? "checked" : "unchecked";
  return new BrowserActionError(
    "INPUT_NOT_APPLIED",
    `The control${label ? ` (${label})` : ""} is still ${state} after ${want ? "check()" : "uncheck()"} clicked it; the click did not toggle it. Inspect it with bu.state() before retrying, or click it directly if it is not a native checkbox.`,
  );
}
