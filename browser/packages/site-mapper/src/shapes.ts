// Saved output shapes for mapped site operations: a named, deterministic projection of an
// operation's answer (selected dot paths / nested compact mappings), kept in the site's folder
// beside its model as shapes.json. Projection is pure and model-free; unknown shapes fail closed
// before any call runs, and no response values or credentials are ever stored here.

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadModel, siteDir, siteName, writeAtomic } from "./registry.js";
import type { SiteModel } from "./types.js";

export const SHAPES_FILE = "shapes.json";
export const SHAPES_VERSION = 1;
export const SHAPE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_FIELDS = 100;
const MAX_DEPTH = 5;
const MAX_PATH_LENGTH = 240;

/** One output field: a source dot path, or a nested mapping producing an object. */
export type ShapeField = string | ShapeFields;
export interface ShapeFields {
  [key: string]: ShapeField;
}

/** One saved shape definition, as stored in shapes.json. */
export interface ShapeDefinition {
  version: 1;
  fields: ShapeFields;
}

/** One named shape with its operation and site, as returned by list/get/set. */
export interface ShapeEntry {
  site: string;
  operation: string;
  name: string;
  version: 1;
  fields: ShapeFields;
}

/** The versioned shapes file for one site. */
export interface SiteShapes {
  version: 1;
  shapes: Record<string, Record<string, ShapeDefinition>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function shapesPath(site: string): string {
  return join(siteDir(site), SHAPES_FILE);
}

/** Segments of a dot/bracket path; rejects empty segments and prototype-polluting keys. */
function checkPathText(path: string): string {
  if (typeof path !== "string") throw new Error("Shape path must be a string");
  const text = path.trim();
  if (!text) throw new Error("Shape path must not be empty");
  if (text.length > MAX_PATH_LENGTH)
    throw new Error(`Shape path is too long (max ${MAX_PATH_LENGTH} characters)`);
  if (!/^(?:[^[\]]|\[[^\]]*\])*$/.test(text))
    throw new Error(`Invalid shape path "${path}": unclosed or stray bracket`);
  if (/\][^.[\]]/.test(text))
    throw new Error(`Invalid shape path "${path}": unexpected character after "]"`);
  if (text.startsWith(".") || text.endsWith(".") || text.includes(".."))
    throw new Error(`Invalid shape path "${path}": empty segment`);
  return text;
}

function unquoteKey(inner: string): string {
  const trimmed = inner.trim();
  if (trimmed.length >= 2 && (trimmed[0] === "'" || trimmed[0] === '"')) {
    if (trimmed[trimmed.length - 1] !== trimmed[0])
      throw new Error("Shape path has an unclosed quote");
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function pushSegment(path: string, raw: string, segments: string[]): void {
  const segment = raw.trim();
  if (!segment) throw new Error(`Invalid shape path "${path}": empty segment`);
  if (UNSAFE_KEYS.has(segment))
    throw new Error(`Invalid shape path "${path}": unsafe key "${segment}"`);
  if (hasControl(segment))
    throw new Error(`Invalid shape path "${path}": control characters are not allowed`);
  segments.push(segment);
}

export function parseShapePath(path: string): string[] {
  const text = checkPathText(path);
  const expanded = text.replace(/\[([^\]]*)\]/g, (_, inner: string) => `.${unquoteKey(inner)}`);
  const segments: string[] = [];
  for (const part of expanded.split(".")) pushSegment(path, part, segments);
  if (!segments.length) throw new Error("Shape path must have at least one segment");
  return segments;
}

function checkFieldName(key: string): void {
  if (!key.trim() || key.length > 80)
    throw new Error(`Invalid shape field name "${key}" (1-80 characters)`);
  if (UNSAFE_KEYS.has(key)) throw new Error(`Invalid shape field name "${key}": unsafe key`);
  if (hasControl(key))
    throw new Error(`Invalid shape field name "${key}": control characters are not allowed`);
}

function validateShapeValue(
  key: string,
  value: unknown,
  depth: number,
  state: { count: number },
  where: string,
): ShapeField {
  if (typeof value === "string") {
    state.count += 1;
    if (state.count > MAX_FIELDS)
      throw new Error(`Shape mapping has too many fields (max ${MAX_FIELDS})`);
    parseShapePath(value.trim());
    return value.trim();
  }
  if (isRecord(value)) return validateShapeFields(value, depth + 1, state, `${where}.${key}`);
  throw new Error(`Shape field "${key}" must be a dot path string or a nested mapping of fields`);
}

/** Validates a compact output mapping (max 100 fields, 5 nested levels, safe keys/paths). */
export function validateShapeFields(
  fields: unknown,
  depth = 0,
  state: { count: number } = { count: 0 },
  where = "fields",
): ShapeFields {
  if (depth > MAX_DEPTH)
    throw new Error(`Shape mapping is nested too deeply (max ${MAX_DEPTH} levels)`);
  if (!isRecord(fields)) throw new Error(`Shape ${where} must be a JSON object`);
  const keys = Object.keys(fields);
  if (!keys.length) throw new Error(`Shape ${where} must have at least one field`);
  const out: ShapeFields = {};
  for (const key of keys) {
    checkFieldName(key);
    out[key] = validateShapeValue(key, fields[key], depth, state, where);
  }
  return out;
}

export function validateShapeName(name: unknown): string {
  if (typeof name !== "string" || !SHAPE_NAME_PATTERN.test(name))
    throw new Error(
      "Shape name must be 1-64 characters: letters, digits, dots, underscores or dashes, starting with a letter or digit",
    );
  return name;
}

function validateOperationId(operation: unknown): string {
  if (typeof operation !== "string" || !operation.trim())
    throw new Error("Shape needs an operation id");
  const id = operation.trim();
  if (UNSAFE_KEYS.has(id)) throw new Error(`Invalid operation id "${id}"`);
  return id;
}

function invalidFile(site: string, why: string): Error {
  return new Error(
    `Saved shapes for ${site} are invalid (${why}); fix ${SHAPES_FILE} in the site folder.`,
  );
}

function parseShapeFile(site: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidFile(site, "not valid JSON");
  }
}

function validateSavedShape(
  site: string,
  operation: string,
  name: string,
  definition: unknown,
): ShapeDefinition {
  try {
    validateShapeName(name);
    if (!isRecord(definition) || definition.version !== SHAPES_VERSION)
      throw new Error("unsupported shape version");
    return { version: SHAPES_VERSION, fields: validateShapeFields(definition.fields) };
  } catch (error) {
    throw invalidFile(
      site,
      `${operation}/${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateOperationShapes(
  site: string,
  operation: string,
  named: unknown,
): Record<string, ShapeDefinition> {
  if (!operation.trim() || UNSAFE_KEYS.has(operation))
    throw invalidFile(site, `invalid operation id "${operation}"`);
  if (!isRecord(named)) throw invalidFile(site, `shapes for ${operation} must be an object`);
  const entries: Record<string, ShapeDefinition> = {};
  for (const [name, definition] of Object.entries(named))
    entries[name] = validateSavedShape(site, operation, name, definition);
  return entries;
}

/** Reads and validates the site's shapes.json (empty when the file does not exist yet). */
export async function readSiteShapes(siteInput: string): Promise<SiteShapes> {
  const site = siteName(siteInput);
  let text: string;
  try {
    text = await readFile(shapesPath(site), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: SHAPES_VERSION, shapes: {} };
    throw error;
  }
  const parsed = parseShapeFile(site, text);
  if (!isRecord(parsed) || parsed.version !== SHAPES_VERSION)
    throw invalidFile(
      site,
      `unsupported version ${String((parsed as { version?: unknown })?.version ?? "missing")}`,
    );
  if (!isRecord(parsed.shapes)) throw invalidFile(site, "missing shapes object");
  const shapes: SiteShapes["shapes"] = {};
  for (const [operation, named] of Object.entries(parsed.shapes))
    shapes[operation] = validateOperationShapes(site, operation, named);
  return { version: SHAPES_VERSION, shapes };
}

async function writeSiteShapes(siteInput: string, data: SiteShapes): Promise<void> {
  const site = siteName(siteInput);
  await mkdir(siteDir(site), { recursive: true });
  await writeAtomic(shapesPath(site), JSON.stringify(data, null, 2) + "\n", 0o600);
}

/** Fails clearly when the site is not mapped or the operation is unknown, before touching shapes. */
export async function assertMappedOperation(
  siteInput: string,
  operation: string,
): Promise<SiteModel> {
  const site = siteName(siteInput);
  const model = await loadModel(site);
  if (!model) throw new Error(`${site} is not mapped yet. Map it first: graft map ${site}`);
  const id = validateOperationId(operation);
  const known = [
    ...model.operations.map((item) => item.id),
    ...(model.pages ?? []).map((item) => item.id),
  ];
  if (!known.includes(id))
    throw new Error(
      `${site} has no operation ${id}.${known.length ? ` Known operations: ${known.join(", ")}` : ""}`,
    );
  return model;
}

function entry(
  site: string,
  operation: string,
  name: string,
  definition: ShapeDefinition,
): ShapeEntry {
  return { site, operation, name, version: SHAPES_VERSION, fields: definition.fields };
}

function unknownShape(
  site: string,
  operation: string,
  name: string,
  saved: Record<string, ShapeDefinition>,
): Error {
  const names = Object.keys(saved).sort();
  return new Error(
    names.length
      ? `Unknown shape "${name}" for ${site} ${operation}. Available shapes: ${names.join(", ")}. Inspect one with: graft sites shape get ${site} ${operation} <name>`
      : `No shapes saved for ${site} ${operation}. Save one with: graft sites shape set ${site} ${operation} ${name} --fields id,title`,
  );
}

/** All shapes saved for one mapped operation, sorted by name. */
export async function listShapes(siteInput: string, operation: string): Promise<ShapeEntry[]> {
  const site = siteName(siteInput);
  const model = await assertMappedOperation(site, operation);
  void model;
  const id = validateOperationId(operation);
  const saved = await readSiteShapes(site);
  return Object.keys(saved.shapes[id] ?? {})
    .sort()
    .map((name) =>
      entry(
        site,
        id,
        name,
        (saved.shapes[id] as Record<string, ShapeDefinition>)[name] as ShapeDefinition,
      ),
    );
}

/** One saved shape; throws a clear error listing what is available when unknown. */
export async function getShape(
  siteInput: string,
  operation: string,
  name: string,
): Promise<ShapeEntry> {
  const site = siteName(siteInput);
  await assertMappedOperation(site, operation);
  const id = validateOperationId(operation);
  const shapeName = validateShapeName(name);
  const saved = await readSiteShapes(site);
  const definition = saved.shapes[id]?.[shapeName];
  if (!definition) throw unknownShape(site, id, shapeName, saved.shapes[id] ?? {});
  return entry(site, id, shapeName, definition);
}

/** Saves (or replaces) a named shape for a mapped site operation, atomically. */
export async function saveShape(
  siteInput: string,
  operation: string,
  name: string,
  fields: unknown,
): Promise<ShapeEntry> {
  const site = siteName(siteInput);
  await assertMappedOperation(site, operation);
  const id = validateOperationId(operation);
  const shapeName = validateShapeName(name);
  const validFields = validateShapeFields(fields);
  const saved = await readSiteShapes(site);
  saved.shapes[id] = {
    ...(saved.shapes[id] ?? {}),
    [shapeName]: { version: SHAPES_VERSION, fields: validFields },
  };
  await writeSiteShapes(site, saved);
  return entry(site, id, shapeName, { version: SHAPES_VERSION, fields: validFields });
}

/** Deletes one shape; throws when it does not exist. */
export async function deleteShape(
  siteInput: string,
  operation: string,
  name: string,
): Promise<{ site: string; operation: string; name: string; deleted: true }> {
  const site = siteName(siteInput);
  await assertMappedOperation(site, operation);
  const id = validateOperationId(operation);
  const shapeName = validateShapeName(name);
  const saved = await readSiteShapes(site);
  const named = saved.shapes[id];
  if (!named?.[shapeName]) throw unknownShape(site, id, shapeName, named ?? {});
  delete named[shapeName];
  if (Object.keys(named).length === 0) delete saved.shapes[id];
  await writeSiteShapes(site, saved);
  return { site, operation: id, name: shapeName, deleted: true };
}

function jsonLiteral(value: unknown): { value: unknown } | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return { value };
  if (typeof value === "number") return { value: Number.isFinite(value) ? value : null };
  if (typeof value === "bigint") return { value: value.toString() };
  if (value === undefined || typeof value === "function" || typeof value === "symbol")
    return { value: null };
  return undefined;
}

function cloneFields(value: Record<string, unknown>, seen: Set<object>, depth: number): unknown {
  const object: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    Object.defineProperty(object, key, {
      value: cloneJson(value[key], seen, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return object;
}

function cloneJson(value: unknown, seen: Set<object> = new Set(), depth = 0): unknown {
  const literal = jsonLiteral(value);
  if (literal) return literal.value;
  if (typeof value !== "object" || value === null) return null;
  if (seen.has(value) || depth > 60) return null;
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((item) => cloneJson(item, seen, depth + 1))
    : cloneFields(value as Record<string, unknown>, seen, depth);
  seen.delete(value);
  return out;
}

function projectPath(value: unknown, segments: readonly string[], index = 0): unknown {
  if (index === segments.length) return cloneJson(value);
  const segment = segments[index] as string;
  if (segment === "*") {
    if (Array.isArray(value)) return value.map((item) => projectPath(item, segments, index + 1));
    if (isRecord(value))
      return Object.keys(value)
        .filter((key) => !UNSAFE_KEYS.has(key))
        .map((key) => projectPath(value[key], segments, index + 1));
    return null;
  }
  if (Array.isArray(value)) {
    if (!/^(0|[1-9]\d*)$/.test(segment)) return null;
    const at = Number(segment);
    return at < value.length ? projectPath(value[at], segments, index + 1) : null;
  }
  if (isRecord(value)) {
    if (UNSAFE_KEYS.has(segment) || !Object.hasOwn(value, segment)) return null;
    return projectPath(value[segment], segments, index + 1);
  }
  return null;
}

function projectFields(value: unknown, fields: ShapeFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const projected =
      typeof field === "string"
        ? projectPath(value, parseShapePath(field))
        : projectFields(value, field);
    Object.defineProperty(out, key, {
      value: projected,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/**
 * Projects a value through a validated shape mapping. Every mapped output key is always
 * present; a path that matches nothing (or a non-JSON value) is null. A wildcard `*` maps an
 * array (or object values) in order. If the root value is an array, each item is projected with
 * the same mapping.
 */
export function projectShape(value: unknown, fields: ShapeFields): unknown {
  const valid = validateShapeFields(fields);
  return Array.isArray(value)
    ? value.map((item) => projectFields(item, valid))
    : projectFields(value, valid);
}

/** Resolves a saved shape for a call; unknown names fail closed with the available list. */
export async function prepareShape(
  siteInput: string,
  operation: string,
  name: string,
): Promise<ShapeDefinition> {
  const site = siteName(siteInput);
  const id = validateOperationId(operation);
  const shapeName = validateShapeName(name);
  const saved = await readSiteShapes(site);
  const definition = saved.shapes[id]?.[shapeName];
  if (!definition) throw unknownShape(site, id, shapeName, saved.shapes[id] ?? {});
  return definition;
}

/** Applies a saved shape to a value; unknown shape names fail closed. */
export async function applyNamedShape(
  siteInput: string,
  operation: string,
  name: string,
  value: unknown,
): Promise<unknown> {
  const definition = await prepareShape(siteInput, operation, name);
  return projectShape(value, definition.fields);
}
