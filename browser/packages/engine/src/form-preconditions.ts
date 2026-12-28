// Narrow machine-readable precondition codes for form and element actions.
// Preserves existing behavior when no precondition fails; `option_not_found` returns
// candidate `{ value, label }` pairs inside per-process CSPRNG-nonce content boundaries.

import {
  processBoundaryNonce,
  sanitizeBoundaryOrigin,
  wrapContentBoundary,
  type BoundaryMeta,
} from "@browserkit/protocol";

export const FORM_PRECONDITION_CODES = [
  "not_editable",
  "read_only",
  "not_checkable",
  "option_not_found",
  "not_multiple",
  "malformed_value",
] as const;

export type FormPreconditionCode = (typeof FORM_PRECONDITION_CODES)[number];

export interface OptionCandidate {
  value: string;
  label: string;
}

export interface FormPreconditionData {
  options?: OptionCandidate[];
  _boundary?: BoundaryMeta;
}

export interface FormPreconditionError extends Error {
  code: FormPreconditionCode;
  data?: FormPreconditionData;
}

export interface FormFieldShape {
  tag?: string;
  type?: string;
  role?: string;
  readOnly?: boolean;
  ariaReadOnly?: string | boolean;
  contentEditable?: boolean;
  multiple?: boolean;
  options?: OptionCandidate[];
}

const NON_EDITABLE_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "image",
  "checkbox",
  "radio",
  "file",
  "hidden",
  "color",
  "range",
]);

const CHECKABLE_ROLES = new Set(["checkbox", "radio", "switch"]);

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;
const DATETIME_LOCAL_RE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function isMalformedValueForType(type: string, value: unknown): boolean {
  const text = String(value ?? "").trim();
  if (text === "") return false;
  if (type === "number" || type === "range") return !NUMBER_RE.test(text);
  if (type === "date") return !DATE_RE.test(text);
  if (type === "time") return !TIME_RE.test(text);
  if (type === "datetime-local") return !DATETIME_LOCAL_RE.test(text);
  if (type === "email") return !EMAIL_RE.test(text);
  if (type === "url") {
    try {
      const parsed = new URL(text);
      return parsed.protocol !== "http:" && parsed.protocol !== "https:";
    } catch {
      return true;
    }
  }
  return false;
}

/** Check fill preconditions on a form field shape. Returns undefined when safe to fill. */
export function checkFillPrecondition(
  field: FormFieldShape,
  value: unknown,
): FormPreconditionCode | undefined {
  if (field.readOnly === true || field.ariaReadOnly === true || field.ariaReadOnly === "true") {
    return "read_only";
  }
  const tag = (field.tag ?? "").toLowerCase();
  const type = (field.type ?? "text").toLowerCase();
  const role = (field.role ?? "").toLowerCase();
  if (tag === "select" || tag === "button") return "not_editable";
  if (tag === "input" && NON_EDITABLE_INPUT_TYPES.has(type)) return "not_editable";
  if (!tag && role && CHECKABLE_ROLES.has(role)) return "not_editable";
  if (tag && tag !== "input" && tag !== "textarea" && !field.contentEditable) return "not_editable";
  if (tag === "input" && isMalformedValueForType(type, value)) return "malformed_value";
  return undefined;
}

/** Check check/uncheck preconditions on a control shape. Returns undefined when checkable. */
export function checkCheckPrecondition(field: FormFieldShape): FormPreconditionCode | undefined {
  const type = (field.type ?? "").toLowerCase();
  const role = (field.role ?? "").toLowerCase();
  if (CHECKABLE_ROLES.has(type) || CHECKABLE_ROLES.has(role)) return undefined;
  return "not_checkable";
}

/** Check select preconditions on a select/listbox shape. Returns undefined when valid. */
export function checkSelectPrecondition(
  field: FormFieldShape,
  values: readonly string[],
): { code: FormPreconditionCode; candidates?: OptionCandidate[] } | undefined {
  if (values.length > 1 && field.multiple !== true) return { code: "not_multiple" };
  if (field.options && field.options.length > 0) {
    for (const want of values) {
      const target = normalize(want);
      const matched = field.options.some(
        (opt) => normalize(opt.value) === target || normalize(opt.label) === target,
      );
      if (!matched) {
        return {
          code: "option_not_found",
          candidates: field.options.map((o) => ({ value: o.value, label: o.label })),
        };
      }
    }
  }
  return undefined;
}

/** Construct a structured form precondition error. For `option_not_found`, wraps candidates in a boundary. */
export function createFormPreconditionError(
  code: FormPreconditionCode,
  message: string,
  options: { candidates?: OptionCandidate[]; origin?: string; nonce?: string } = {},
): FormPreconditionError {
  if (code === "option_not_found") {
    const candidates = (options.candidates ?? []).map((c) => ({
      value: String(c.value ?? ""),
      label: String(c.label ?? ""),
    }));
    const nonce = options.nonce ?? processBoundaryNonce();
    const origin = sanitizeBoundaryOrigin(options.origin);
    const _boundary: BoundaryMeta = origin ? { nonce, origin } : { nonce };
    const wrapped = wrapContentBoundary(JSON.stringify(candidates), {
      nonce,
      ...(origin ? { origin } : {}),
      label: "untrusted-option-candidates",
    });
    const error = new Error(`${code}: ${message}\n${wrapped}`) as FormPreconditionError;
    error.code = code;
    error.data = { options: candidates, _boundary };
    return error;
  }
  const error = new Error(`${code}: ${message}`) as FormPreconditionError;
  error.code = code;
  return error;
}
