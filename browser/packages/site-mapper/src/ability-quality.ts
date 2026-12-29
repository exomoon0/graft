// Checks an ability must pass before it is stored, with no model involved:
// - its output: requested fields filled, no code or markup leftovers, rows that vary, no field
//   holding a whole card's badge text, no cut-off text;
// - its safety label: a flow that signs out, signs in or changes the account is never a `read`;
// - its source: a live session, bearer or CSRF token is read at run time, never stored verbatim.

import type { Ability } from "./abilities.js";
import { rowsOf } from "./ability-records.js";

export type OutputFinding =
  | "empty_field"
  | "zero_field"
  | "leftover"
  | "duplicate_rows"
  | "constant_field"
  | "card_text"
  | "truncated"
  | "unread_number"
  | "garbled_text"
  | "invisible_chars"
  | "format_mismatch"
  | "case_variant"
  | "collapsed_text";

export interface OutputIssue {
  check: OutputFinding;
  field?: string;
  detail: string;
}

export interface LintOutputOptions {
  /** Optional output JSON schema (properties/type/format) for unread_number and format_mismatch. */
  schema?: Record<string, unknown>;
}

const LEFTOVER =
  /\bundefined\b|\[object Object\]|<\/?(?:div|span|script|style)\b|\bfunction\s*\(|\{\{[^}]*\}\}|^\s*[.#][\w-]+\s*\{/i;
// Short status labels a card carries next to the real value (badges, ribbons, promos).
const BADGE =
  /\b\d{1,3}% on time\b|\b(?:guest favou?rite|best seller|sponsored|recommended|top rated|new|sold out|limited offer|free cancellation)\b/i;
// Classic UTF-8-as-Latin-1/Windows-1252 mojibake or replacement character.
const GARBLED =
  /\uFFFD|Ã[\x80-\xBF]|â€[\x80-\xBF\u0152-\u017E\u2018-\u203A\u2122]|Â[\xA0-\xBF]|ðŸ[\x80-\xBF]/;
// Zero-width, bidi control, soft hyphen, word joiner, BOM, or invisible formatting code points.
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/;
// Collapsed/unexpanded UI text markers left at the tail of an extracted field.
const COLLAPSED =
  /\b(?:show more|read more|see more|view more|load more|continue reading)\s*(?:…|\.\.\.|»|›|▾|▼)?\s*$/i;
// Field names that normally hold numeric values.
const NUMERIC_FIELD_NAME =
  /(?:^|_)(?:price|cost|amount|total|rating|score|count|qty|quantity|views|likes|stars|followers|replies|duration|minutes|seconds|age|year|num|number)$/i;
// Formatted number inside sibling text (currency, percent, or comma-grouped number).
const FORMATTED_NUMBER = /[$€£₹¥]\s*\d|\d+(?:\.\d+)?%|\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/;
const ISO_DATETIME_TZ =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const ISO_DATETIME_NAIVE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLASH_DATE = /^\d{1,2}\/\d{1,2}\/\d{2,4}$/;
const MONTH_DATE =
  /^(?:\d{1,2}\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?$/i;

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && !value.trim());
}

function recordsOf(results: readonly unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const result of results) {
    const rows = rowsOf(result) ?? [result];
    for (const row of rows)
      if (row && typeof row === "object" && !Array.isArray(row))
        out.push(row as Record<string, unknown>);
  }
  return out;
}

/** The fields an ability promises: its required outputs, else its output properties. */
export function requestedFields(ability: Pick<Ability, "outputs">): string[] {
  const outputs = (ability.outputs ?? {}) as {
    required?: unknown;
    properties?: unknown;
    items?: { required?: unknown; properties?: unknown };
  };
  const source = outputs.items ?? outputs;
  if (Array.isArray(source.required))
    return source.required.filter((key): key is string => typeof key === "string");
  if (source.properties && typeof source.properties === "object")
    return Object.keys(source.properties);
  return [];
}

/**
 * Lints the results of an ability's test runs. Empty means the output looks right. `fields` are the
 * requested fields; without them every field any row carries is checked for emptiness.
 */
export function lintOutput(
  results: readonly unknown[],
  fields: readonly string[] = [],
  options: LintOutputOptions = {},
): OutputIssue[] {
  const rows = recordsOf(results);
  if (!rows.length) return [];
  const keys = fields.length ? [...fields] : [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const props = schemaProperties(options.schema);
  const issues: OutputIssue[] = [];
  for (const key of keys) issues.push(...fieldIssues(key, rows, props[key]));
  if (rows.length > 1 && new Set(rows.map((row) => JSON.stringify(row))).size === 1)
    issues.push({ check: "duplicate_rows", detail: `all ${rows.length} rows are identical` });
  return issues;
}

function schemaProperties(
  schema?: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  if (!schema || typeof schema !== "object") return {};
  const items = schema.items as { properties?: unknown } | undefined;
  const raw = items?.properties ?? schema.properties;
  return raw && typeof raw === "object" ? (raw as Record<string, Record<string, unknown>>) : {};
}

function fieldIssues(
  key: string,
  rows: Record<string, unknown>[],
  propSchema?: Record<string, unknown>,
): OutputIssue[] {
  const values = rows.map((row) => row[key]);
  const unread = unreadNumberIssue(key, rows, propSchema);
  if (values.every(isBlank)) {
    const empty: OutputIssue = {
      check: "empty_field",
      field: key,
      detail: `${key} is empty in every row`,
    };
    return unread ? [empty, unread] : [empty];
  }
  const issues: OutputIssue[] = zeroIssues(key, values);
  if (unread) issues.push(unread);
  const texts = values.filter((value): value is string => typeof value === "string");
  issues.push(...textIssues(key, texts, rows.length, propSchema));
  return issues;
}

function textIssues(
  key: string,
  texts: string[],
  rowCount: number,
  propSchema?: Record<string, unknown>,
): OutputIssue[] {
  const issues: OutputIssue[] = [];
  const matchers: Array<{
    test: (t: string) => boolean;
    check: OutputFinding;
    detail: (t: string) => string;
  }> = [
    {
      test: (t) => LEFTOVER.test(t),
      check: "leftover",
      detail: (t) => `${key} holds "${t.slice(0, 40)}"`,
    },
    {
      test: (t) => GARBLED.test(t),
      check: "garbled_text",
      detail: (t) => `${key} contains garbled text "${t.slice(0, 40)}"`,
    },
    {
      test: (t) => INVISIBLE.test(t),
      check: "invisible_chars",
      detail: () => `${key} contains invisible/zero-width characters`,
    },
    {
      test: (t) => COLLAPSED.test(t),
      check: "collapsed_text",
      detail: (t) => `${key} ends with collapsed marker "${t.slice(-30)}"`,
    },
  ];
  for (const matcher of matchers) {
    const hit = texts.find(matcher.test);
    if (hit) issues.push({ check: matcher.check, field: key, detail: matcher.detail(hit) });
  }
  const badge = texts.find((text) => BADGE.test(text) && text.length <= 40);
  if (badge && texts.every((text) => BADGE.test(text) || isBlank(text))) {
    issues.push({ check: "card_text", field: key, detail: `${key} holds badge text "${badge}"` });
  }
  if (texts.some((text) => /(?:…|\.\.\.)\s*$/.test(text))) {
    issues.push({ check: "truncated", field: key, detail: `${key} is cut off with "…"` });
  }
  const formatIssue = formatMismatchIssue(key, texts, propSchema);
  if (formatIssue) issues.push(formatIssue);
  const caseIssue = caseVariantIssue(key, texts);
  if (caseIssue) issues.push(caseIssue);
  if (
    rowCount >= 3 &&
    texts.length === rowCount &&
    new Set(texts).size === 1 &&
    !isBlank(texts[0])
  ) {
    issues.push({
      check: "constant_field",
      field: key,
      detail: `${key} is "${texts[0]}" in every row`,
    });
  }
  return issues;
}

function isNumericSchema(propSchema?: Record<string, unknown>): boolean {
  const type = propSchema?.type;
  return type === "number" || type === "integer";
}

function unreadNumberIssue(
  key: string,
  rows: Record<string, unknown>[],
  propSchema?: Record<string, unknown>,
): OutputIssue | undefined {
  const expectsNumber = isNumericSchema(propSchema) || NUMERIC_FIELD_NAME.test(key);
  if (!expectsNumber) return undefined;
  for (const row of rows) {
    if (!isBlank(row[key])) continue;
    for (const [otherKey, otherValue] of Object.entries(row)) {
      if (otherKey === key || typeof otherValue !== "string") continue;
      if (FORMATTED_NUMBER.test(otherValue)) {
        return {
          check: "unread_number",
          field: key,
          detail: `${key} is empty while ${otherKey} holds "${otherValue.slice(0, 40)}"`,
        };
      }
    }
  }
  return undefined;
}

type DateFormatFamily =
  "iso_datetime_tz" | "iso_datetime_naive" | "iso_date" | "slash_date" | "month_date";

function dateFormatOf(text: string): DateFormatFamily | undefined {
  const trimmed = text.trim();
  if (ISO_DATETIME_TZ.test(trimmed)) return "iso_datetime_tz";
  if (ISO_DATETIME_NAIVE.test(trimmed)) return "iso_datetime_naive";
  if (ISO_DATE.test(trimmed)) return "iso_date";
  if (SLASH_DATE.test(trimmed)) return "slash_date";
  if (MONTH_DATE.test(trimmed)) return "month_date";
  return undefined;
}

function formatMismatchIssue(
  key: string,
  texts: readonly string[],
  propSchema?: Record<string, unknown>,
): OutputIssue | undefined {
  const nonBlank = texts.filter((text) => text.trim().length > 0);
  if (!nonBlank.length) return undefined;
  const families = new Map<DateFormatFamily, string>();
  for (const value of nonBlank) {
    const family = dateFormatOf(value);
    if (family && !families.has(family)) families.set(family, value.trim());
  }
  if (propSchema?.format === "date-time") {
    const naive = families.get("iso_datetime_naive");
    if (naive) {
      return {
        check: "format_mismatch",
        field: key,
        detail: `${key} is declared date-time but "${naive}" lacks a timezone offset`,
      };
    }
  }
  if (families.size >= 2) {
    const seen = [...families.entries()].map(([family, sample]) => `${family}("${sample}")`);
    return {
      check: "format_mismatch",
      field: key,
      detail: `${key} mixes date/timezone formats: ${seen.join(", ")}`,
    };
  }
  if (families.has("iso_datetime_tz")) {
    const zones = new Set(
      nonBlank
        .map((value) => {
          const match = /(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value.trim());
          return match ? match[0].toUpperCase() : undefined;
        })
        .filter((z): z is string => Boolean(z)),
    );
    if (zones.size >= 2) {
      return {
        check: "format_mismatch",
        field: key,
        detail: `${key} mixes timezone offsets: ${[...zones].join(", ")}`,
      };
    }
  }
  return undefined;
}

function caseVariantIssue(key: string, texts: readonly string[]): OutputIssue | undefined {
  const byFold = new Map<string, Set<string>>();
  for (const raw of texts) {
    const value = raw.trim();
    if (!value) continue;
    const folded = value.toLowerCase();
    const set = byFold.get(folded) ?? new Set<string>();
    set.add(value);
    byFold.set(folded, set);
    if (set.size >= 2) {
      const variants = [...set].slice(0, 3).map((v) => `"${v}"`);
      return {
        check: "case_variant",
        field: key,
        detail: `${key} has case variants ${variants.join(" vs ")}`,
      };
    }
  }
  return undefined;
}

/** Share of rows a number may be 0 in before the field reads as unmapped (DEV.to reading time 0
 * on 4 of 5 rows passed every test: a parse that fell back to 0 looks like a value). */
const ZERO_SHARE = 0.75;

function zeroIssues(key: string, values: readonly unknown[]): OutputIssue[] {
  const numbers = values.filter(
    (value) =>
      typeof value === "number" ||
      (typeof value === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value)),
  );
  if (values.length < 3 || numbers.length !== values.length) return [];
  const zeros = numbers.filter((value) => Number(value) === 0).length;
  if (zeros / values.length < ZERO_SHARE) return [];
  return [
    {
      check: "zero_field",
      field: key,
      detail: `${key} is 0 in ${zeros} of ${values.length} rows (likely not read from the page)`,
    },
  ];
}

/** Throws when the output lint finds a problem; the message says what to fix. */
export function assertOutput(
  name: string,
  results: readonly unknown[],
  fields: readonly string[],
): void {
  const issues = lintOutput(results, fields);
  if (!issues.length) return;
  throw new Error(
    `ABILITY_OUTPUT_INVALID: ${name}: ${issues.map((issue) => issue.detail).join("; ")}. ` +
      "Fix the selectors or field mapping so each requested field has its real value",
  );
}

// Steps that sign out, sign in or change the account. A flow with one of these is never a read.
const AUTH_ACTION =
  /\b(?:log ?out|sign ?out|log ?in|sign ?in|sign ?up|register|switch account|delete account|deactivate|change (?:password|email|username)|update[-_ ]?username|reset password|two[- ]factor|verify (?:email|phone))\b|\/(?:logout|signout|login|signin)\b/i;
// Graft's own sign-in helper keeps a read signed in; it is not part of the site's flow.
const OWN_SIGN_IN = /\bbu\.signIn\w*\s*\(/g;

/** Words describing what each way does: step targets, script source, request paths. */
function wayWords(ability: Ability): string[] {
  const words: string[] = [];
  for (const way of ability.ways) {
    if (way.kind === "script") words.push(way.code.replace(OWN_SIGN_IN, ""));
    else if (way.kind === "steps" && Array.isArray(way.steps))
      for (const step of way.steps) words.push(stepWords(step));
  }
  return words;
}

function stepWords(step: unknown): string {
  if (!step || typeof step !== "object") return "";
  const shape = step as {
    target?: { name?: unknown; text?: unknown };
    args?: unknown[];
    expectRequest?: { path?: unknown };
  };
  return [shape.target?.name, shape.target?.text, shape.expectRequest?.path, ...(shape.args ?? [])]
    .filter((item): item is string => typeof item === "string")
    .join(" ");
}

/** The first sign-out, sign-in or account-change action the ability performs. */
export function authAction(ability: Ability): string | undefined {
  for (const text of wayWords(ability)) {
    const match = AUTH_ACTION.exec(text);
    if (match) return match[0];
  }
  return undefined;
}

/** The sign-in, sign-out or account action a script performs, if any. */
export function scriptAuthAction(code: string): string | undefined {
  return AUTH_ACTION.exec(code.replace(OWN_SIGN_IN, ""))?.[0];
}

/** Refuses a `read` label on a flow that signs out, signs in or changes the account. */
export function assertReadIsSafe(ability: Ability): void {
  if (ability.kind !== "read") return;
  const action = authAction(ability);
  if (action)
    throw new Error(
      `ABILITY_AUTH_FLOW: ${ability.name} performs "${action}", so it is not a read. ` +
        "Sign-in and sign-out flows are not saved as abilities; save account changes as a write",
    );
}

// A captured token written into a way: CSRF, session or auth values assigned to a literal.
const TOKEN_LITERAL =
  /\b(?:x-?csrf-?token|csrf[_-]?token|xsrf[_-]?token|x-xsrf-token|session[_-]?(?:id|token)|sessionid|auth[_-]?token|id[_-]?token|refresh[_-]?token|access[_-]?token|bearer)\b["']?\s*[:=,]\s*["'](?<value>[A-Za-z0-9._~+/=%-]{16,})["']/i;

/** Every live token the run saw (cookies, auth headers), passed in by the caller. */
export function embeddedToken(ability: Ability, live: readonly string[] = []): string | undefined {
  const source = JSON.stringify(ability.ways).replace(/\\"/g, '"');
  const literal = TOKEN_LITERAL.exec(source);
  if (literal) return literal[0].split(/[:=,]/)[0]?.replace(/["']/g, "").trim();
  return live.find((token) => token.length >= 16 && source.includes(token))
    ? "a live session token"
    : undefined;
}

export function assertNoToken(ability: Ability, live: readonly string[] = []): void {
  const found = embeddedToken(ability, live);
  if (found)
    throw new Error(
      `ABILITY_HARDCODED_TOKEN: ${ability.name} stores ${found} verbatim. ` +
        "Read it from the page or cookie at run time instead",
    );
}
