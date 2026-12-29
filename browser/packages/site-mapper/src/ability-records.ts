// Reads that return records. A read ability whose ways page an API, find records in a tree or map
// fields runs through the recipe runtime, so everything a migrated recipe could do (cursor paging,
// record mapping, filters, threads, derived inputs) still works. Every list read also gets one
// caller contract: limit/cursor in, items/next_cursor/has_more out, with a cursor that survives
// rows being added or removed between calls, and declared checks that fail loudly when the site
// ignored an input.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Ability, AbilityHost, AbilityVia, AbilityWay, AbilityWayApi } from "./abilities.js";
import { recordKey } from "./recipe-map.js";
import type { RecipeStrategy, SiteRecipe } from "./recipes.js";
import { runRecipe } from "./runtime/recipe.js";

/** A rule a returned record must satisfy whenever the caller passed `input`. */
export interface AbilityCheck {
  input: string;
  /** Record field (dot path) the input should constrain. */
  field: string;
  op: "eq" | "lt" | "lte" | "gt" | "gte" | "contains";
}

export interface AbilityPage {
  items: unknown[];
  next_cursor: string | null;
  has_more: boolean;
}

/** Keys of the last rows returned, remembered so the next page finds its place again. */
const SEEN = 16;

/** True when a read ability needs the recipe runtime: paging, record search or mapping. */
export function usesRecordRuntime(ability: Ability): boolean {
  if (ability.kind !== "read") return false;
  if (ability.options.recordMapping || ability.options.paging) return true;
  return ability.ways.some((way) => way.kind === "api" && (way.paging || way.records));
}

/** The recipe this ability was (or would have been), so the recipe runtime can run it. */
export function recipeFromAbility(ability: Ability): SiteRecipe {
  const mapping = (ability.options.recordMapping ?? {}) as Partial<SiteRecipe> & {
    resultKind?: SiteRecipe["kind"];
  };
  return {
    version: 1,
    name: ability.name,
    site: ability.site,
    ...(ability.description ? { description: ability.description } : {}),
    ...(mapping.resultKind ? { kind: mapping.resultKind } : {}),
    strategies: ability.ways.flatMap((way) => strategyFromWay(way, ability)),
    ...(mapping.map ? { map: mapping.map } : {}),
    ...(mapping.key ? { key: mapping.key } : {}),
    ...(mapping.filter ? { filter: mapping.filter } : {}),
    ...(mapping.limit ? { limit: mapping.limit } : {}),
    ...(mapping.thread ? { thread: mapping.thread } : {}),
    ...(mapping.derive ? { derive: mapping.derive } : {}),
    createdAt: ability.createdAt,
    updatedAt: ability.updatedAt,
  };
}

function apiStrategy(way: AbilityWayApi, ability: Ability): RecipeStrategy[] {
  const operation = way.operation ?? way.operations?.[0]?.operation;
  if (!operation) return [];
  const pagination = way.paging ?? ability.options.paging;
  return [
    {
      kind: "api",
      operation,
      ...(way.open ? { open: way.open } : {}),
      ...(way.params ? { params: way.params as never } : {}),
      ...(pagination ? { pagination } : {}),
      ...(way.records ? { records: way.records } : {}),
    },
  ];
}

function strategyFromWay(way: AbilityWay, ability: Ability): RecipeStrategy[] {
  if (way.kind === "api") return apiStrategy(way, ability);
  if (way.kind === "page")
    return [{ kind: "collect", collect: way.collect ?? { row: "body", fields: {} } }];
  if (way.kind === "steps")
    return [
      {
        kind: "workflow",
        ...(way.name ? { name: way.name } : {}),
        ...(way.workflow ? { workflow: way.workflow } : {}),
        ...(way.params ? { params: way.params as never } : {}),
      },
    ];
  return way.runtime === "page" ? [{ kind: "script", code: way.code }] : [];
}

export interface RecordRun {
  result: unknown[];
  via: AbilityVia;
  failures: { via: AbilityVia; error: string }[];
}

/** Runs a record read through the recipe runtime; `wanted` stops paging once enough rows exist. */
export async function readRecords(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  wanted?: number,
): Promise<RecordRun> {
  const call = host.call;
  if (!call) throw new Error("No site API transport");
  const run = await runRecipe({
    site: ability.site,
    recipe: recipeFromAbility(ability),
    inputs,
    host: { ...host, call },
    ...(wanted ? { limit: wanted } : {}),
    trackHealth: false,
  });
  return {
    result: run.records,
    via: viaOf(run.strategy ?? "api"),
    failures: run.attempts.map((attempt) => ({
      via: viaOf(attempt.strategy),
      error: attempt.error ?? "failed",
    })),
  };
}

function viaOf(strategy: string): AbilityVia {
  if (strategy === "collect") return "page";
  if (strategy === "workflow") return "steps";
  if (strategy === "script") return "script";
  return "api";
}

/** The list inside a result: an array, or {items|records|results|data}. */
export function rowsOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return undefined;
  for (const key of ["items", "records", "results", "data"]) {
    const rows = (value as Record<string, unknown>)[key];
    if (Array.isArray(rows)) return rows;
  }
  return undefined;
}

interface Cursor {
  /** Format version. */
  v: 1;
  /** Rows returned so far. */
  o: number;
  /** Keys of the last rows returned. */
  k: string[];
  /** SHA-256 hex digest binding this cursor to origin and query inputs. */
  h?: string;
}

export interface PageRowsOptions {
  limit?: number;
  cursor?: string;
  key?: string;
  inputs?: Record<string, unknown>;
  origin?: string;
  secret?: string | Buffer;
}

const CURSOR_PREFIX = "pc1";
const DEFAULT_CURSOR_SECRET = randomBytes(32);

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

function bindingHash(origin?: string, inputs?: Record<string, unknown>): string | undefined {
  if (origin === undefined && inputs === undefined) return undefined;
  return createHash("sha256")
    .update(canonicalize({ origin: origin ?? "", inputs: inputs ?? {} }))
    .digest("hex")
    .slice(0, 32);
}

function signCursor(payload: Cursor, secret: string | Buffer): string {
  const body = `${CURSOR_PREFIX}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function keyOf(row: unknown, field?: string): string {
  return row && typeof row === "object"
    ? recordKey(row as Record<string, unknown>, field)
    : JSON.stringify(row);
}

function verifySignature(body: string, signature: string, secret: string | Buffer): void {
  const expectedSig = createHmac("sha256", secret).update(body).digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(signature, "base64url");
  } catch {
    throw new Error("ABILITY_BAD_CURSOR: invalid cursor signature");
  }
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    throw new Error("ABILITY_BAD_CURSOR: invalid cursor signature");
  }
}

function isValidCursorPayload(value: Partial<Cursor>): value is Cursor {
  const validOffset = typeof value.o === "number" && Number.isInteger(value.o) && value.o >= 0;
  const validKeys = Array.isArray(value.k) && value.k.every((item) => typeof item === "string");
  return value.v === 1 && validOffset && validKeys;
}

function parseCursorPayload(encoded: string): Cursor {
  let value: Partial<Cursor>;
  try {
    value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<Cursor>;
  } catch {
    throw new Error("ABILITY_BAD_CURSOR: pass back next_cursor exactly as returned");
  }
  if (!isValidCursorPayload(value)) {
    throw new Error("ABILITY_BAD_CURSOR: pass back next_cursor exactly as returned");
  }
  return value;
}

function assertCursorBinding(actual?: string, expected?: string): void {
  if (expected === undefined && actual === undefined) return;
  const a = Buffer.from(actual ?? "", "utf8");
  const b = Buffer.from(expected ?? "", "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error("ABILITY_BAD_CURSOR: cursor does not match the current query or origin");
  }
}

function decode(cursor: string, secret: string | Buffer, expectedBinding?: string): Cursor {
  const parts = cursor.split(".");
  if (parts.length !== 3 || parts[0] !== CURSOR_PREFIX || !parts[1] || !parts[2]) {
    throw new Error("ABILITY_BAD_CURSOR: pass back next_cursor exactly as returned");
  }
  verifySignature(`${parts[0]}.${parts[1]}`, parts[2], secret);
  const value = parseCursorPayload(parts[1]);
  assertCursorBinding(value.h, expectedBinding);
  return value;
}

function cursorStartIndex(keys: readonly string[], cursor: Cursor): number {
  for (let index = cursor.k.length - 1; index >= 0; index--) {
    const found = keys.lastIndexOf(cursor.k[index] ?? "");
    if (found >= 0) return found + 1;
  }
  return Math.min(cursor.o, keys.length);
}

/**
 * One page of rows. The cursor is HMAC-signed (pc1.<payload>.<sig>) and optionally bound to
 * query inputs and origin so tampered or cross-query/cross-origin cursors are refused.
 */
export function pageRows(rows: unknown[], options: PageRowsOptions): AbilityPage {
  const limit = Math.max(1, Math.floor(options.limit ?? 50));
  const secret = options.secret ?? DEFAULT_CURSOR_SECRET;
  const binding = bindingHash(options.origin, options.inputs);
  const cursor: Cursor = options.cursor
    ? decode(options.cursor, secret, binding)
    : { v: 1, o: 0, k: [] };
  const keys = rows.map((row) => keyOf(row, options.key));
  const start = cursorStartIndex(keys, cursor);
  const seen = new Set(cursor.k);
  const items: unknown[] = [];
  let index = start;
  for (; index < rows.length && items.length < limit; index++) {
    if (!seen.has(keys[index] ?? "")) items.push(rows[index]);
  }
  const has_more = index < rows.length;
  const returned = [...cursor.k, ...items.map((row) => keyOf(row, options.key))].slice(-SEEN);
  const next: Cursor = {
    v: 1,
    o: cursor.o + items.length,
    k: returned,
    ...(binding !== undefined ? { h: binding } : {}),
  };
  return { items, next_cursor: has_more ? signCursor(next, secret) : null, has_more };
}

function valueAt(row: unknown, path: string): unknown {
  let value = row;
  for (const key of path.split(".")) value = (value as Record<string, unknown> | undefined)?.[key];
  return value;
}

const CHECK_OPS = new Set<AbilityCheck["op"]>(["eq", "lt", "lte", "gt", "gte", "contains"]);

/**
 * A row proves a filter only when the checked field is present and satisfies the comparison.
 * A missing or non-numeric value cannot prove the site applied the input, so it counts as
 * broken rather than passing silently.
 */
function holds(value: unknown, wanted: unknown, op: AbilityCheck["op"]): boolean {
  if (value === undefined || value === null) return false;
  if (op === "contains") return String(value).toLowerCase().includes(String(wanted).toLowerCase());
  if (op === "eq") return String(value).toLowerCase() === String(wanted).toLowerCase();
  const text = String(value)
    .trim()
    .replace(/[^0-9.+-]/g, "");
  if (!text || !/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return false;
  const left = Number(text);
  const right = Number(wanted);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return { lt: left < right, lte: left <= right, gt: left > right, gte: left >= right }[op];
}

function invalidCheck(check: unknown, index: number, ability: Ability): string | undefined {
  if (!check || typeof check !== "object" || Array.isArray(check))
    return `ABILITY_CHECK_INVALID: ${ability.name} check ${index + 1} is not an object`;
  const value = check as Partial<AbilityCheck>;
  if (typeof value.input !== "string" || !value.input)
    return `ABILITY_CHECK_INVALID: ${ability.name} check ${index + 1} names no input`;
  if (typeof value.field !== "string" || !value.field)
    return `ABILITY_CHECK_INVALID: ${ability.name} check ${index + 1} names no field`;
  if (!CHECK_OPS.has(value.op as AbilityCheck["op"]))
    return (
      `ABILITY_CHECK_INVALID: ${ability.name} check ${index + 1} uses unsupported op ` +
      `${JSON.stringify(value.op)}; supported: ${[...CHECK_OPS].join(", ")}`
    );
  return undefined;
}

/**
 * Throws INPUT_NOT_APPLIED when the caller passed an input a check covers and returned rows break
 * it: the site ignored a filter, so the rows answer a different question than the one asked.
 */
export function assertInputsApplied(
  ability: Ability,
  inputs: Record<string, unknown>,
  result: unknown,
): void {
  const checks = (ability.options.checks ?? []) as unknown[];
  const rows = rowsOf(result) ?? (result && typeof result === "object" ? [result] : []);
  for (const [index, raw] of checks.entries()) {
    const problem = invalidCheck(raw, index, ability);
    if (problem) throw new Error(problem);
    const check = raw as AbilityCheck;
    const wanted = inputs[check.input];
    if (wanted === undefined || wanted === null || wanted === "") continue;
    const broken = rows.filter((row) => !holds(valueAt(row, check.field), wanted, check.op));
    if (broken.length)
      throw new Error(
        `INPUT_NOT_APPLIED: ${ability.site} ${ability.name} ignored ${check.input}=${JSON.stringify(wanted)}: ` +
          `${broken.length} of ${rows.length} rows have ${check.field} not ${check.op} it ` +
          JSON.stringify({
            code: "input_not_applied",
            field: check.input,
            requested: wanted,
            retry: "same_key",
          }),
      );
  }
}
