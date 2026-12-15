// Bounded parameters for restricted mapped-read grants: which keys a call may carry and
// how large each value may be. Kept apart from the grant store (user-grants.ts) so the
// validation rules stay readable on their own.

const MAX_STRING_LENGTH = 4096;
const MAX_ARRAY_ITEMS = 1000;
const MAX_PARAM_KEYS = 32;
const MAX_ALLOWED_VALUES = 64;

export type MappedParamType = "string" | "number" | "boolean" | "array";

/** Bounds for one allowed parameter key. Absent fields fall back to the grant/default caps. */
export interface ParamBound {
  type?: MappedParamType;
  /** String values: maximum length. */
  maxLength?: number;
  /** Array values: maximum item count. */
  maxItems?: number;
  /** Number values: inclusive bounds. */
  min?: number;
  max?: number;
  /** Closed allowlist of scalar values (strings, numbers, booleans). */
  allowedValues?: (string | number | boolean)[];
  /** Array item checks. */
  itemType?: "string" | "number" | "boolean";
  itemMaxLength?: number;
  itemMin?: number;
  itemMax?: number;
}

export interface ParamBounds {
  /** The only parameter keys a call under this grant may carry. Extra keys are refused. */
  allowedKeys: string[];
  params?: Record<string, ParamBound>;
  /** Grant-wide caps, applied when a per-key bound does not tighten them. */
  maxStringLength?: number;
  maxArrayItems?: number;
}

export const DEFAULT_MAX_STRING_LENGTH = 256;
export const DEFAULT_MAX_ARRAY_ITEMS = 32;

export type ParamValidation =
  | { ok: true; params: Record<string, unknown> }
  | {
      ok: false;
      code: "UNKNOWN_PARAM" | "PARAM_OUT_OF_BOUNDS" | "PARAM_TYPE_MISMATCH";
      reason: string;
    };

function validCount(value: unknown, name: string, ceiling: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > ceiling)
    throw new Error(`${name} takes an integer from 1 to ${ceiling}.`);
  return value;
}

function validFinite(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${name} takes a finite number.`);
  return value;
}

const COUNT_FIELDS = [
  ["maxLength", MAX_STRING_LENGTH],
  ["maxItems", MAX_ARRAY_ITEMS],
  ["itemMaxLength", MAX_STRING_LENGTH],
] as const;
const FINITE_FIELDS = ["min", "max", "itemMin", "itemMax"] as const;

function cleanAllowedValues(key: string, values: unknown): (string | number | boolean)[] {
  if (!Array.isArray(values) || values.length > MAX_ALLOWED_VALUES)
    throw new Error(`--param-max: "${key}" allowed values take at most ${MAX_ALLOWED_VALUES}.`);
  for (const entry of values)
    if (!["string", "number", "boolean"].includes(typeof entry))
      throw new Error(`--param-max: "${key}" allowed values must be strings, numbers or booleans.`);
  return [...(values as (string | number | boolean)[])];
}

function checkRange(
  key: string,
  lo: number | undefined,
  hi: number | undefined,
  item: boolean,
): void {
  if (lo !== undefined && hi !== undefined && lo > hi)
    throw new Error(
      `--param-max: "${key}" ${item ? "itemMin is above its itemMax" : "min is above its max"}.`,
    );
}

function cleanBound(key: string, bound: ParamBound): ParamBound {
  if (bound.type !== undefined && !["string", "number", "boolean", "array"].includes(bound.type))
    throw new Error(`--param-max: "${key}" type must be string, number, boolean or array.`);
  if (bound.itemType !== undefined && !["string", "number", "boolean"].includes(bound.itemType))
    throw new Error(`--param-max: "${key}" items must be string, number or boolean.`);
  const clean: ParamBound = {};
  if (bound.type) clean.type = bound.type;
  if (bound.itemType) clean.itemType = bound.itemType;
  for (const [field, ceiling] of COUNT_FIELDS) {
    const value = validCount(bound[field], `--param-max ${key} ${field}`, ceiling);
    if (value !== undefined) clean[field] = value;
  }
  for (const field of FINITE_FIELDS) {
    const value = validFinite(bound[field], `--param-max ${key} ${field}`);
    if (value !== undefined) clean[field] = value;
  }
  checkRange(key, clean.min, clean.max, false);
  checkRange(key, clean.itemMin, clean.itemMax, true);
  if (bound.allowedValues !== undefined)
    clean.allowedValues = cleanAllowedValues(key, bound.allowedValues);
  return clean;
}

function cleanAllowedKeys(keys: unknown): string[] {
  if (!Array.isArray(keys) || keys.length > MAX_PARAM_KEYS)
    throw new Error(`--param-keys takes at most ${MAX_PARAM_KEYS} allowed parameter names.`);
  const allowed: string[] = [];
  for (const key of keys) {
    if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key))
      throw new Error(`--param-keys: "${String(key)}" is not a valid parameter name.`);
    if (allowed.includes(key)) throw new Error(`--param-keys: "${key}" is listed twice.`);
    allowed.push(key);
  }
  return allowed;
}

function cleanParams(
  value: ParamBounds,
  allowedKeys: readonly string[],
): Record<string, ParamBound> {
  const params: Record<string, ParamBound> = {};
  for (const [key, bound] of Object.entries(value.params ?? {})) {
    if (!allowedKeys.includes(key))
      throw new Error(`--param-max: bounds for "${key}" but "${key}" is not in --param-keys.`);
    if (!bound || typeof bound !== "object" || Array.isArray(bound))
      throw new Error(`--param-max: bounds for "${key}" must be an object.`);
    params[key] = cleanBound(key, bound);
  }
  return params;
}

/** Validate caller-supplied bounds at grant time; throws with the offending flag named. */
export function validParamBounds(value: ParamBounds | undefined): ParamBounds {
  if (value === undefined) return { allowedKeys: [] };
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("--param-keys takes an object of allowed parameter names and bounds.");
  const allowedKeys = cleanAllowedKeys(value.allowedKeys);
  const params = cleanParams(value, allowedKeys);
  const maxStringLength = validCount(
    value.maxStringLength,
    "--param-max-string",
    MAX_STRING_LENGTH,
  );
  const maxArrayItems = validCount(value.maxArrayItems, "--param-max-array", MAX_ARRAY_ITEMS);
  return {
    allowedKeys,
    ...(Object.keys(params).length ? { params } : {}),
    ...(maxStringLength !== undefined ? { maxStringLength } : {}),
    ...(maxArrayItems !== undefined ? { maxArrayItems } : {}),
  };
}

/** Stored bounds, or null when the stored value is not bounds this build understands. */
export function storedParamBounds(value: unknown): ParamBounds | null {
  try {
    if (value === undefined) return { allowedKeys: [] };
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return validParamBounds(value as ParamBounds);
  } catch {
    return null;
  }
}

type Scalar = string | number | boolean;

function stringProblem(
  label: string,
  value: string,
  bound: ParamBound,
  bounds: ParamBounds,
  item: boolean,
): ParamValidation | undefined {
  const cap = item
    ? (bound.itemMaxLength ?? bounds.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH)
    : (bound.maxLength ?? bounds.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH);
  if (value.length > cap)
    return {
      ok: false,
      code: "PARAM_OUT_OF_BOUNDS",
      reason: `${label} is ${value.length} characters; this grant allows at most ${cap}.`,
    };
  return undefined;
}

function numberProblem(
  label: string,
  value: number,
  bound: ParamBound,
  item: boolean,
): ParamValidation | undefined {
  if (!Number.isFinite(value))
    return { ok: false, code: "PARAM_TYPE_MISMATCH", reason: `${label} must be a finite number.` };
  const min = item ? bound.itemMin : bound.min;
  const max = item ? bound.itemMax : bound.max;
  if (min !== undefined && value < min)
    return {
      ok: false,
      code: "PARAM_OUT_OF_BOUNDS",
      reason: `${label} is below this grant's minimum ${min}.`,
    };
  if (max !== undefined && value > max)
    return {
      ok: false,
      code: "PARAM_OUT_OF_BOUNDS",
      reason: `${label} is above this grant's maximum ${max}.`,
    };
  return undefined;
}

function scalarProblem(
  key: string,
  value: unknown,
  bound: ParamBound,
  bounds: ParamBounds,
  item = false,
): ParamValidation | undefined {
  const label = item ? `${key}[]` : key;
  if (
    bound.allowedValues !== undefined &&
    !item &&
    !(bound.allowedValues as unknown[]).includes(value)
  )
    return { ok: false, code: "PARAM_OUT_OF_BOUNDS", reason: `${label} is not an allowed value.` };
  if (typeof value === "string") return stringProblem(label, value, bound, bounds, item);
  if (typeof value === "number") return numberProblem(label, value, bound, item);
  if (typeof value === "boolean") return undefined;
  return {
    ok: false,
    code: "PARAM_TYPE_MISMATCH",
    reason: `${label} must be a string, number, boolean or array of those.`,
  };
}

function arrayParam(
  key: string,
  value: unknown[],
  bound: ParamBound,
  bounds: ParamBounds,
): ParamValidation {
  if (bound.type !== undefined && bound.type !== "array")
    return {
      ok: false,
      code: "PARAM_TYPE_MISMATCH",
      reason: `${key} must be a ${bound.type}, not an array.`,
    };
  const cap = bound.maxItems ?? bounds.maxArrayItems ?? DEFAULT_MAX_ARRAY_ITEMS;
  if (value.length > cap)
    return {
      ok: false,
      code: "PARAM_OUT_OF_BOUNDS",
      reason: `${key} has ${value.length} items; this grant allows at most ${cap}.`,
    };
  for (const entry of value) {
    const problem = arrayItemProblem(key, entry, bound, bounds);
    if (problem) return problem;
  }
  return { ok: true, params: { [key]: [...value] } };
}

function arrayItemProblem(
  key: string,
  entry: unknown,
  bound: ParamBound,
  bounds: ParamBounds,
): ParamValidation | undefined {
  if (entry !== null && typeof entry === "object")
    return {
      ok: false,
      code: "PARAM_TYPE_MISMATCH",
      reason: `${key}[] must be scalars, not nested values.`,
    };
  if (bound.itemType && typeof entry !== bound.itemType)
    return {
      ok: false,
      code: "PARAM_TYPE_MISMATCH",
      reason: `${key}[] items must be ${bound.itemType}s.`,
    };
  return scalarProblem(key, entry, bound, bounds, true);
}

function scalarParam(
  key: string,
  value: unknown,
  bound: ParamBound,
  bounds: ParamBounds,
): ParamValidation {
  if (value !== null && typeof value === "object")
    return {
      ok: false,
      code: "PARAM_TYPE_MISMATCH",
      reason: `${key} must be a scalar or an array, not an object.`,
    };
  if (bound.type && typeof value !== bound.type)
    return { ok: false, code: "PARAM_TYPE_MISMATCH", reason: `${key} must be a ${bound.type}.` };
  const problem = scalarProblem(key, value, bound, bounds);
  if (problem) return problem;
  return { ok: true, params: { [key]: value as Scalar } };
}

/**
 * Validate call parameters against a grant's bounds: only allowed keys, every value within
 * its per-key (or grant-wide, or default) caps. Out-of-bounds and unknown parameters are
 * refused outright — never silently clamped into a different call than the one asked for.
 */
export function validateMappedReadParams(
  bounds: ParamBounds,
  params: Record<string, unknown>,
): ParamValidation {
  if (!params || typeof params !== "object" || Array.isArray(params))
    return { ok: false, code: "PARAM_TYPE_MISMATCH", reason: "parameters must be an object." };
  const allowed = new Set(bounds.allowedKeys);
  for (const key of Object.keys(params))
    if (!allowed.has(key))
      return {
        ok: false,
        code: "UNKNOWN_PARAM",
        reason: `parameter "${key}" is not allowed by this grant (allowed: ${bounds.allowedKeys.join(", ") || "none"}).`,
      };
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const bound = bounds.params?.[key] ?? {};
    const checked = Array.isArray(value)
      ? arrayParam(key, value, bound, bounds)
      : scalarParam(key, value, bound, bounds);
    if (!checked.ok) return checked;
    Object.assign(clean, checked.params);
  }
  return { ok: true, params: clean };
}
