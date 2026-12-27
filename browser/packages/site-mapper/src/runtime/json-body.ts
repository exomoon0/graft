import { isSealedValue } from "../sealed.js";
import type { JsonSchema, Operation } from "../types.js";

// Helpers for learned JSON read replay: safely seed non-sensitive structure/defaults from a
// captured sample, merge minimal nested overrides without wiping siblings, and validate the
// assembled JSON body against the inferred schema before sending over the network.

const UNSAFE_SAMPLE_KEY =
  /pass(word)?|pwd|secret|token|csrf|xsrf|nonce|auth(orization)?|session|signature|sig$|cookie|otp|pin$|cvv|cvc|card|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|bearer|jwt|credential|email|phone|mobile|iban|ssn|request[-_]?id|req[-_]?id|trace[-_]?id|span[-_]?id|correlation[-_]?id|visitor[-_]?id|device[-_]?id|user[-_]?id|account[-_]?id|member[-_]?id|profile[-_]?id|fingerprint|telemetry|analytics|tracking|timestamp|click[-_]?id|client[-_]?id/i;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BEARER_VALUE = /^Bearer\s+\S+/i;
const JWT_VALUE = /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const ENUM_LIKE = /^[A-Z][A-Z0-9_]*$/;
const MINTED_VALUE = /^[A-Za-z0-9+/=_-]{32,}$/;
const MAX_SCHEMA_FIELDS = 24;
const MAX_DEPTH = 6;

export interface BodyIssue {
  path: string;
  kind: "missing" | "type" | "enum";
  expected: string;
  actual?: string;
  message: string;
}

export interface BodyValidationResult {
  issues: BodyIssue[];
  missingRequired: string[];
  typeErrors: string[];
  availableFields: string[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isSafePathKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_KEYS.has(key);
}

function isUnsafeStringValue(value: string): boolean {
  if (isSealedValue(value)) return true;
  if (BEARER_VALUE.test(value) || JWT_VALUE.test(value) || EMAIL_VALUE.test(value)) return true;
  if (!ENUM_LIKE.test(value) && MINTED_VALUE.test(value) && /\d|[+/=]/.test(value)) return true;
  return false;
}

function becameEmptyObject(original: unknown, cleaned: unknown): boolean {
  if (!isPlainRecord(original) || !isPlainRecord(cleaned)) return false;
  return Object.keys(original).length > 0 && Object.keys(cleaned).length === 0;
}

function sanitizeArray(items: unknown[], depth: number): unknown[] {
  const out: unknown[] = [];
  for (const item of items) {
    const cleaned = sanitizeSampleValue(item, depth + 1);
    if (cleaned === undefined || becameEmptyObject(item, cleaned)) continue;
    out.push(cleaned);
  }
  return out;
}

function sanitizeObject(record: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (!isSafePathKey(key) || UNSAFE_SAMPLE_KEY.test(key)) continue;
    const cleaned = sanitizeSampleValue(item, depth + 1);
    if (cleaned === undefined || becameEmptyObject(item, cleaned)) continue;
    out[key] = cleaned;
  }
  return out;
}

/**
 * Deeply clones a captured JSON sample value while stripping unsafe keys (secrets, session tokens,
 * credentials, PII, transient/tracking IDs) and unsafe values (sealed handles, Bearer/JWT tokens,
 * emails, high-entropy minted tokens). Returns `undefined` when the value itself must be dropped.
 */
export function sanitizeSampleValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return isUnsafeStringValue(value) ? undefined : value;
  if (Array.isArray(value)) return sanitizeArray(value, depth);
  if (!isPlainRecord(value)) return undefined;
  return sanitizeObject(value, depth);
}

/**
 * Safe non-sensitive structure/defaults seeded from a read operation's last captured JSON body.
 * Returns `{}` for non-reads, non-object bodies, or when everything was stripped.
 */
export function seedJsonReadBody(operation: Operation, sample: unknown): Record<string, unknown> {
  if (operation.role !== "read" || !isPlainRecord(sample)) return {};
  const cleaned = sanitizeSampleValue(sample);
  return isPlainRecord(cleaned) ? cleaned : {};
}

/**
 * Recursively merges plain objects without mutating either input. Arrays and scalars in `patch`
 * replace those in `base`.
 */
export function deepMergeBody(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (isSafePathKey(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!isSafePathKey(key) || value === undefined) continue;
    const prev = out[key];
    out[key] = isPlainRecord(prev) && isPlainRecord(value) ? deepMergeBody(prev, value) : value;
  }
  return out;
}

/** True when a caller param key uses dotted nested-override syntax (e.g. `searchParameters.input`). */
export function isDottedBodyKey(key: string): boolean {
  if (!key || key.startsWith("$") || key.startsWith(".") || key.endsWith(".")) return false;
  if (!key.includes(".")) return false;
  const parts = key.split(".");
  return parts.every((part) => isSafePathKey(part));
}

function cloneContainer(
  value: unknown,
  nextPart: string | undefined,
): unknown[] | Record<string, unknown> {
  if (Array.isArray(value)) return [...value];
  if (isPlainRecord(value)) return { ...value };
  return /^\d+$/.test(nextPart ?? "") ? [] : {};
}

/**
 * Sets a value at a dotted path (supporting numeric array indices like `components.0.window.size`)
 * without mutating the original object graph.
 */
export function setDottedPath(target: unknown, path: string, value: unknown): unknown {
  const parts = path.split(".").filter(Boolean);
  if (!parts.length || parts.some((part) => !isSafePathKey(part))) return target;
  return setParts(target, parts, 0, value);
}

export function setParts(target: unknown, parts: string[], index: number, value: unknown): unknown {
  const part = parts[index];
  if (part === undefined || !isSafePathKey(part)) return target;
  const container = cloneContainer(target, part);
  if (index === parts.length - 1) {
    (container as Record<string, unknown>)[part] = value;
    return container;
  }
  const currentChild = (container as Record<string, unknown>)[part];
  (container as Record<string, unknown>)[part] = setParts(currentChild, parts, index + 1, value);
  return container;
}

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function schemaTypeList(schema: JsonSchema): string[] {
  const raw = schema.type;
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  return [];
}

function typeLabel(schema: JsonSchema): string {
  const types = schemaTypeList(schema);
  return types.length ? types.join(" | ") : "any";
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === "null") return value === null;
  if (expected === "array") return Array.isArray(value);
  if (expected === "object") return isPlainRecord(value);
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === expected;
}

function hasObjectSchema(schema: JsonSchema | undefined): schema is JsonSchema {
  if (!schema || !isPlainRecord(schema)) return false;
  return (
    isPlainRecord(schema.properties) || Array.isArray(schema.required) || schema.type === "object"
  );
}

function requiredSetOf(schema: JsonSchema): Set<string> {
  return new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
}

function collectNestedFields(prop: JsonSchema, path: string, out: string[], depth: number): void {
  if (isPlainRecord(prop.properties)) {
    collectSchemaFields(prop, path, requiredSetOf(prop), out, depth + 1);
    return;
  }
  if (prop.type === "array" && isPlainRecord(prop.items) && isPlainRecord(prop.items.properties)) {
    collectSchemaFields(prop.items, `${path}[]`, requiredSetOf(prop.items), out, depth + 1);
  }
}

function collectSchemaFields(
  schema: JsonSchema,
  prefix: string,
  requiredSet: Set<string>,
  out: string[],
  depth = 0,
): void {
  if (depth > 3 || out.length >= MAX_SCHEMA_FIELDS) return;
  if (!isPlainRecord(schema.properties)) return;
  for (const [key, propRaw] of Object.entries(schema.properties)) {
    if (out.length >= MAX_SCHEMA_FIELDS) break;
    const prop = isPlainRecord(propRaw) ? propRaw : {};
    const path = prefix ? `${prefix}.${key}` : key;
    const label = requiredSet.has(key) ? `${typeLabel(prop)}, required` : typeLabel(prop);
    out.push(`${path} (${label})`);
    collectNestedFields(prop, path, out, depth);
  }
}

function joinFieldPath(prefix: string, key: string): string {
  return prefix ? `${prefix}.${key}` : key;
}

function checkEnum(schema: JsonSchema, value: unknown, path: string, issues: BodyIssue[]): void {
  if (!Array.isArray(schema.enum) || !schema.enum.length || value === undefined) return;
  if (schema.enum.some((allowed) => Object.is(allowed, value))) return;
  const expected = schema.enum.map((item) => JSON.stringify(item)).join(", ");
  issues.push({
    path: path || "body",
    kind: "enum",
    expected,
    actual: JSON.stringify(value),
    message: `${path || "body"}: expected one of ${expected}, got ${JSON.stringify(value)}`,
  });
}

function validateObject(
  schema: JsonSchema,
  value: Record<string, unknown>,
  path: string,
  issues: BodyIssue[],
  depth: number,
): void {
  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  for (const key of requiredSetOf(schema)) {
    if (value[key] !== undefined) continue;
    const prop = isPlainRecord(properties[key]) ? properties[key] : {};
    const expected = typeLabel(prop);
    const fieldPath = joinFieldPath(path, key);
    issues.push({
      path: fieldPath,
      kind: "missing",
      expected,
      message: `${fieldPath} (expected ${expected})`,
    });
  }
  for (const [key, propRaw] of Object.entries(properties)) {
    if (value[key] === undefined || !isPlainRecord(propRaw)) continue;
    validateNode(propRaw, value[key], joinFieldPath(path, key), issues, depth + 1);
  }
}

function validateArray(
  schema: JsonSchema,
  value: unknown[],
  path: string,
  issues: BodyIssue[],
  depth: number,
): void {
  if (!isPlainRecord(schema.items)) return;
  const limit = Math.min(value.length, 50);
  for (let i = 0; i < limit; i++) {
    validateNode(schema.items, value[i], `${path}[${i}]`, issues, depth + 1);
  }
}

function validateNode(
  schema: JsonSchema,
  value: unknown,
  path: string,
  issues: BodyIssue[],
  depth = 0,
): void {
  if (depth > MAX_DEPTH) return;
  const types = schemaTypeList(schema);
  if (types.length && !types.some((expected) => matchesType(value, expected))) {
    const actual = valueType(value);
    const label = types.join(" | ");
    issues.push({
      path: path || "body",
      kind: "type",
      expected: label,
      actual,
      message: `${path || "body"}: expected ${label}, got ${actual}`,
    });
    return;
  }
  checkEnum(schema, value, path, issues);
  if (Array.isArray(value)) validateArray(schema, value, path, issues, depth);
  else if (isPlainRecord(value)) validateObject(schema, value, path, issues, depth);
}

/** Validates an assembled JSON body against `operation.requestBody.schema`. */
export function validateJsonBody(operation: Operation, body: unknown): BodyValidationResult {
  const schema = operation.requestBody?.schema;
  if (!hasObjectSchema(schema)) {
    return { issues: [], missingRequired: [], typeErrors: [], availableFields: [] };
  }
  const topRequired = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const availableFields: string[] = [];
  collectSchemaFields(schema, "", topRequired, availableFields);
  const issues: BodyIssue[] = [];
  validateNode(schema, body, "", issues);
  return {
    issues,
    missingRequired: issues.filter((issue) => issue.kind === "missing").map((issue) => issue.path),
    typeErrors: issues
      .filter((issue) => issue.kind === "type" || issue.kind === "enum")
      .map((issue) => issue.message),
    availableFields,
  };
}

/** Human-readable validation error listing missing required fields, type errors, and schema fields. */
export function formatBodySchemaIssues(operation: Operation, result: BodyValidationResult): string {
  const parts: string[] = [`${operation.id} request body failed schema validation.`];
  if (result.missingRequired.length) {
    parts.push(`Missing required body fields: ${result.missingRequired.join(", ")}.`);
  }
  if (result.typeErrors.length) {
    parts.push(`Type errors: ${result.typeErrors.join("; ")}.`);
  }
  if (result.availableFields.length) {
    parts.push(`Available body schema fields: ${result.availableFields.join(", ")}.`);
  }
  parts.push(
    `Next: pass valid body fields as call("${operation.id}", { ... }) or dotted overrides.`,
  );
  return parts.join(" ");
}

/** Diagnostic body schema summary appended to HTTP 400/422 errors. */
export function formatBodySchemaDetail(operation: Operation, body?: unknown): string | undefined {
  const schema = operation.requestBody?.schema;
  if (!hasObjectSchema(schema)) return undefined;
  const result = validateJsonBody(operation, body);
  const parts: string[] = [];
  if (result.availableFields.length) {
    parts.push(`Body schema fields: ${result.availableFields.join(", ")}.`);
  }
  if (body !== undefined) {
    if (result.missingRequired.length) {
      parts.push(`Missing required body fields: ${result.missingRequired.join(", ")}.`);
    }
    if (result.typeErrors.length) {
      parts.push(`Body type errors: ${result.typeErrors.join("; ")}.`);
    }
  }
  return parts.length ? parts.join(" ") : undefined;
}
