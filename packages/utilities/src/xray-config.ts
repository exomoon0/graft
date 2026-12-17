import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  XrayConfigError,
  XraySelectorError,
  type LoadedXrayConfig,
  type NormalisedEnrichment,
  type PathRead,
  type XrayConfig,
  type XrayEnrichmentSource,
  type XrayEnrichmentValue,
  type XrayFieldSelector,
  type XrayOverlaySettings,
  type XrayPosition,
  type XrayRule,
} from "./xray-types.js";

const POSITIONS = new Set<XrayPosition>(["top-left", "top-right", "bottom-left", "bottom-right"]);

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

const RULE_KEYS = ["id", "match", "fields", "rows", "entity", "enrichment", "enabled"] as const;
const CONFIG_KEYS = ["version", "rules", "enrichment", "overlay"] as const;
const OVERLAY_KEYS = ["title", "position", "maxRows", "enabled"] as const;
const FIELD_KEYS = ["path", "label"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new XrayConfigError(
        `${field}.${key} is not supported. The x-ray overlay is display-only and has no rewrite, removal, or bypass options.`,
      );
    }
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new XrayConfigError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireString(value, field);
}

function positiveInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new XrayConfigError(`${field} must be a positive integer`);
  }
  return parsed;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return value;
}

function resolveLocalPath(value: string, source: string): string {
  const expanded = expandHome(value.trim());
  if (isAbsolute(expanded)) return expanded;
  return resolve(dirname(resolve(source)), expanded);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a full-URL glob. `*` matches any run of characters, so
 * `*` + `/api/items*` matches query strings and absolute URLs alike.
 */
export function compileUrlPattern(pattern: string): RegExp {
  const value = pattern.trim();
  if (value === "") throw new XrayConfigError("URL pattern cannot be empty");
  if (/\s/.test(value)) {
    throw new XrayConfigError(`URL pattern "${pattern}" cannot contain whitespace`);
  }
  if (!value.includes("://") && !value.startsWith("*")) {
    throw new XrayConfigError(
      `URL pattern "${pattern}" must be an absolute URL glob such as https://site.test/api/* or */api/*`,
    );
  }
  const source = value.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}$`);
}

export function matchUrlPattern(pattern: string, url: string): boolean {
  return compileUrlPattern(pattern).test(url);
}

export function isValidUrlPattern(pattern: string): boolean {
  try {
    compileUrlPattern(pattern);
    return true;
  } catch {
    return false;
  }
}

/** JavaScript regex source for the same glob semantics, used by injected scripts. */
export function urlPatternSource(pattern: string): string {
  return compileUrlPattern(pattern).source;
}

type PathToken = string | number | "*";

function bracketToken(inner: string, selector: string): PathToken {
  if (inner === "*") return "*";
  if (/^\d+$/.test(inner)) return Number(inner);
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    return inner.slice(1, -1);
  }
  throw new XraySelectorError(
    `Field path "${selector}" has an invalid bracket segment "[${inner}]"`,
  );
}

function validatePathTokens(tokens: PathToken[], selector: string): void {
  for (const token of tokens) {
    if (typeof token === "string" && FORBIDDEN_SEGMENTS.has(token)) {
      throw new XraySelectorError(`Field path "${selector}" uses the reserved segment "${token}"`);
    }
  }
}

function selectorBody(selector: string): string {
  let value = selector.trim();
  if (value === "") throw new XraySelectorError("Field path cannot be empty");
  if (value.startsWith("$")) value = value.slice(1);
  if (value.startsWith(".")) value = value.slice(1);
  if (value === "") throw new XraySelectorError(`Field path "${selector}" has no segments`);
  return value;
}

function tokenizePath(selector: string): PathToken[] {
  const value = selectorBody(selector);
  const tokens: PathToken[] = [];
  let index = 0;
  while (index < value.length) {
    const char = value[index];
    if (char === ".") {
      index += 1;
      continue;
    }
    if (char === "[") {
      const end = value.indexOf("]", index);
      if (end < 0) throw new XraySelectorError(`Field path "${selector}" has an unclosed bracket`);
      tokens.push(bracketToken(value.slice(index + 1, end).trim(), selector));
      index = end + 1;
      continue;
    }
    let end = index;
    while (end < value.length && value[end] !== "." && value[end] !== "[") end += 1;
    const name = value.slice(index, end);
    if (name.trim() === "") {
      throw new XraySelectorError(`Field path "${selector}" has an empty segment`);
    }
    tokens.push(name);
    index = end;
  }
  validatePathTokens(tokens, selector);
  return tokens;
}

function walkPath(current: unknown, tokens: PathToken[], index: number): unknown[] {
  if (index >= tokens.length) return [current];
  const token = tokens[index] as PathToken;
  if (token === "*") {
    const values: unknown[] = [];
    if (Array.isArray(current)) {
      for (const item of current) values.push(...walkPath(item, tokens, index + 1));
    } else if (isRecord(current)) {
      for (const item of Object.values(current)) {
        values.push(...walkPath(item, tokens, index + 1));
      }
    }
    return values;
  }
  if (typeof token === "number") {
    if (!Array.isArray(current) || token >= current.length) return [];
    return walkPath(current[token], tokens, index + 1);
  }
  if (!isRecord(current) || !Object.hasOwn(current, token)) return [];
  return walkPath(current[token], tokens, index + 1);
}

/**
 * Read one dot/bracket path. A `[*]` segment returns every match as an array;
 * a normal path returns the first match. Missing values are reported, never
 * invented.
 */
export function readPath(value: unknown, selector: string): PathRead {
  const tokens = tokenizePath(selector);
  const matches = walkPath(value, tokens, 0);
  if (tokens.includes("*")) {
    return { found: matches.length > 0, value: matches };
  }
  if (matches.length === 0) return { found: false, value: undefined };
  return { found: true, value: matches[0] };
}

function fieldSelector(raw: unknown, index: number, ruleId: string): XrayFieldSelector {
  if (typeof raw === "string") {
    const path = requireString(raw, `rules[${ruleId}].fields[${index}]`);
    readPath({}, path);
    return { path, label: path };
  }
  if (!isRecord(raw)) {
    throw new XrayConfigError(
      `rules[${ruleId}].fields[${index}] must be a selector string or a {path, label} mapping`,
    );
  }
  assertKnownKeys(raw, FIELD_KEYS, `rules[${ruleId}].fields[${index}]`);
  const path = requireString(raw.path, `rules[${ruleId}].fields[${index}].path`);
  readPath({}, path);
  return {
    path,
    label: optionalString(raw.label, `rules[${ruleId}].fields[${index}].label`) ?? path,
  };
}

function parseMatch(rawMatch: unknown, id: string): string[] {
  const list =
    typeof rawMatch === "string" ? [rawMatch] : Array.isArray(rawMatch) ? rawMatch : null;
  if (!list || list.length === 0) {
    throw new XrayConfigError(`rules[${id}].match must be a URL glob or a non-empty list`);
  }
  return list.map((item, position) => {
    if (typeof item !== "string") {
      throw new XrayConfigError(`rules[${id}].match[${position}] must be a string`);
    }
    compileUrlPattern(item);
    return item.trim();
  });
}

function parseFields(rawFields: unknown, id: string): XrayFieldSelector[] {
  if (!Array.isArray(rawFields) || rawFields.length === 0) {
    throw new XrayConfigError(`rules[${id}].fields must be a non-empty list of selectors`);
  }
  return rawFields.map((item, position) => fieldSelector(item, position, id));
}

function parseRule(raw: unknown, index: number, source: string): XrayRule {
  if (!isRecord(raw)) throw new XrayConfigError(`rules[${index}] must be a mapping`);
  assertKnownKeys(raw, RULE_KEYS, `rules[${index}]`);
  const id = requireString(raw.id, `rules[${index}].id`);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    throw new XrayConfigError(
      `rules[${index}].id "${id}" may only contain letters, numbers, dot, underscore, and hyphen`,
    );
  }
  const match = parseMatch(raw.match, id);
  const fields = parseFields(raw.fields, id);
  const rows = optionalString(raw.rows, `rules[${id}].rows`);
  if (rows) readPath({}, rows);
  const entity = optionalString(raw.entity, `rules[${id}].entity`);
  if (entity) readPath({}, entity);
  const enrichment = optionalString(raw.enrichment, `rules[${id}].enrichment`);
  return {
    id,
    match,
    fields,
    ...(rows ? { rows } : {}),
    ...(entity ? { entity } : {}),
    ...(enrichment ? { enrichment: resolveLocalPath(enrichment, source) } : {}),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
  };
}

function parseOverlay(raw: unknown): XrayOverlaySettings {
  if (raw === undefined || raw === null) {
    return { title: "X-Ray", position: "top-right", maxRows: 8, enabled: true };
  }
  if (!isRecord(raw)) throw new XrayConfigError("overlay must be a mapping");
  assertKnownKeys(raw, OVERLAY_KEYS, "overlay");
  const title = optionalString(raw.title, "overlay.title") ?? "X-Ray";
  const position = optionalString(raw.position, "overlay.position") ?? "top-right";
  if (!POSITIONS.has(position as XrayPosition)) {
    throw new XrayConfigError(`overlay.position must be one of ${[...POSITIONS].join(", ")}`);
  }
  return {
    title,
    position: position as XrayPosition,
    maxRows: Math.min(positiveInt(raw.maxRows, "overlay.maxRows", 8), 50),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
  };
}

export function parseXrayConfig(raw: string, source = "xray-rules.yaml"): XrayConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw, { prettyErrors: true });
  } catch (error) {
    throw new XrayConfigError(
      `Could not parse ${source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) throw new XrayConfigError(`${source} must contain a YAML mapping`);
  assertKnownKeys(parsed, CONFIG_KEYS, source);
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new XrayConfigError(`${source}: unsupported config version ${String(parsed.version)}`);
  }
  const rawRules = parsed.rules;
  if (!Array.isArray(rawRules) || rawRules.length === 0) {
    throw new XrayConfigError(`${source}: rules must be a non-empty list`);
  }
  const rules = rawRules.map((rule, index) => parseRule(rule, index, source));
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new XrayConfigError(`Duplicate x-ray rule id "${rule.id}"`);
    ids.add(rule.id);
  }
  const enrichment = optionalString(parsed.enrichment, "enrichment");
  return {
    version: 1,
    rules,
    ...(enrichment ? { enrichment: resolveLocalPath(enrichment, source) } : {}),
    overlay: parseOverlay(parsed.overlay),
  };
}

export function loadXrayConfig(path: string): LoadedXrayConfig {
  const absolute = resolve(expandHome(path));
  let raw: string;
  try {
    raw = readFileSync(absolute, "utf8");
  } catch (error) {
    throw new XrayConfigError(
      `Could not read x-ray config at ${absolute}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { config: parseXrayConfig(raw, absolute), path: absolute };
}

export function loadXrayEnrichment(path: string): Record<string, XrayEnrichmentValue> {
  const absolute = resolve(expandHome(path));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    throw new XrayConfigError(
      `Could not read x-ray enrichment at ${absolute}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isRecord(parsed)) {
    throw new XrayConfigError(`${absolute} must contain a JSON object keyed by entity id`);
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (
      typeof value !== "string" &&
      !(Array.isArray(value) && value.every((item) => typeof item === "string")) &&
      !isRecord(value)
    ) {
      throw new XrayConfigError(
        `${absolute}: entry "${key}" must be a tag string, a string list, or a mapping`,
      );
    }
  }
  return parsed as Record<string, XrayEnrichmentValue>;
}

/**
 * Load the top-level enrichment file plus any rule-specific files. Rule files
 * take precedence for their own rule, so two rules can tag the same entity id
 * differently without merging unrelated signals.
 */
export function loadXrayConfigEnrichment(config: XrayConfig): XrayEnrichmentSource {
  const global = config.enrichment ? loadXrayEnrichment(config.enrichment) : {};
  const perRule = new Map<string, Record<string, XrayEnrichmentValue>>();
  for (const rule of config.rules) {
    if (!rule.enabled || !rule.enrichment) continue;
    if (rule.enrichment === config.enrichment) continue;
    perRule.set(rule.id, loadXrayEnrichment(rule.enrichment));
  }
  if (perRule.size === 0) return global;
  return (entityId, rule) => perRule.get(rule.id)?.[entityId] ?? global[entityId];
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim());
}

export function normaliseEnrichment(
  value: XrayEnrichmentValue | null | undefined,
): NormalisedEnrichment {
  if (value === null || value === undefined) return { tags: [], extras: {} };
  if (typeof value === "string") return { tags: stringList(value), extras: {} };
  if (Array.isArray(value)) return { tags: [...new Set(stringList(value))], extras: {} };
  const tags: string[] = [];
  const extras: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "tags" || key === "badges") tags.push(...stringList(item));
    else if (key === "tag") tags.push(...stringList(item));
    else extras[key] = item;
  }
  return { tags: [...new Set(tags)], extras };
}

export function lookupEnrichment(
  source: XrayEnrichmentSource | undefined,
  entityId: string,
  rule: XrayRule,
): NormalisedEnrichment {
  if (!source) return { tags: [], extras: {} };
  const raw = typeof source === "function" ? source(entityId, rule) : source[entityId];
  return normaliseEnrichment(raw);
}
