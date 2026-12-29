// Narrow form and click resilience helpers for modern UI kits:
// - CalendarDate validation (rejects impossible dates like 2026-02-30)
// - freeText vs structured saveAndReadBack diffing
// - own-drawn radio/checkbox face classification
// - range input keyup commit requirement
// - contenteditable single-step edit state machine

export interface ReadBackDiffOptions {
  /** When true, compares text loosely (collapses whitespace, trims, ignores case differences). */
  freeText?: boolean;
}

export interface ReadBackDiff {
  matched: boolean;
  mode: "freeText" | "structured";
  expected: string;
  actual: string;
  reason?: string;
}

/** Strict ISO calendar date validation (YYYY-MM-DD), including leap-year rules. */
export function isValidCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** Validate YYYY-MM-DDTHH:MM(:SS(.mmm))? with real calendar date checking. */
export function isValidCalendarDateTime(value: string): boolean {
  const parts = value.trim().split("T");
  if (parts.length !== 2) return false;
  const [datePart, timePart] = parts;
  if (!datePart || !timePart || !isValidCalendarDate(datePart)) return false;
  return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(timePart);
}

function normalizeFreeText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normalizeStructured(value: unknown): string {
  return String(value ?? "").trim();
}

/** Compare a saved form value against its read-back value using freeText or structured semantics. */
export function compareReadBack(
  expected: unknown,
  actual: unknown,
  options: ReadBackDiffOptions = {},
): ReadBackDiff {
  const mode = options.freeText ? "freeText" : "structured";
  const norm = options.freeText ? normalizeFreeText : normalizeStructured;
  const exp = norm(expected);
  const act = norm(actual);
  if (exp === act) return { matched: true, mode, expected: exp, actual: act };
  return {
    matched: false,
    mode,
    expected: exp,
    actual: act,
    reason:
      mode === "freeText"
        ? "read-back text differs after whitespace/case normalization"
        : "read-back structured value does not match expected value",
  };
}

export interface ControlFaceDescriptor {
  tag: string;
  type?: string;
  role?: string;
  visible: boolean;
  /** True when the native input is visually hidden (sr-only / opacity:0) with an own-drawn face. */
  visuallyHidden?: boolean;
  hasLabelFace?: boolean;
  hasVisualSibling?: boolean;
}

export type CheckableTargetKind = "native" | "label_face" | "sibling_face" | "not_checkable";

/** Decide whether to click the native input, its label face, or an own-drawn sibling face. */
export function resolveCheckableFace(control: ControlFaceDescriptor): CheckableTargetKind {
  const tag = control.tag.toLowerCase();
  const type = (control.type ?? "").toLowerCase();
  const role = (control.role ?? "").toLowerCase();
  const isCheckable =
    (tag === "input" && (type === "checkbox" || type === "radio")) ||
    role === "checkbox" ||
    role === "radio" ||
    role === "switch";
  if (!isCheckable) return "not_checkable";
  if (control.visible && !control.visuallyHidden) return "native";
  if (control.hasLabelFace) return "label_face";
  if (control.hasVisualSibling) return "sibling_face";
  return "native";
}

/** Range sliders in React/custom UIs often only commit on keyup after value/input changes. */
export function needsRangeKeyupCommit(tag: string, type?: string): boolean {
  return tag.toLowerCase() === "input" && (type ?? "").toLowerCase() === "range";
}

export type ContentEditableStep =
  "focus" | "select_all" | "delete_selection" | "insert_text" | "verify";

export interface ContentEditableEditPlan {
  steps: ContentEditableStep[];
  clearFirst: boolean;
  targetText: string;
}

export interface ContentEditableState {
  currentText: string;
  nextText: string;
  hasFocus?: boolean;
  isContentEditable: boolean;
}

/**
 * Deterministic single-step edit state machine for contenteditable fields.
 * Skips redundant delete steps when already empty and rejects non-editable elements.
 */
export function planContentEditableEdit(state: ContentEditableState): ContentEditableEditPlan {
  if (!state.isContentEditable) {
    return { steps: [], clearFirst: false, targetText: state.nextText };
  }
  if (state.currentText === state.nextText) {
    return { steps: ["verify"], clearFirst: false, targetText: state.nextText };
  }
  const steps: ContentEditableStep[] = [];
  if (!state.hasFocus) steps.push("focus");
  const clearFirst = state.currentText.length > 0;
  if (clearFirst) {
    steps.push("select_all", "delete_selection");
  }
  if (state.nextText.length > 0) {
    steps.push("insert_text");
  }
  steps.push("verify");
  return { steps, clearFirst, targetText: state.nextText };
}
