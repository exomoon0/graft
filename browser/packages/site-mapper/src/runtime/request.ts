import { randomUUID, randomBytes } from "node:crypto";
import { parseJson } from "../infer/schema.js";
import { declaredInputs, plainInputName } from "./bad-request.js";
import { isSessionSecretHeader } from "../session-headers.js";
import { isTelemetryHeader } from "../infer/operations.js";
import { SECRET_QUERY_PARAM } from "../request-words.js";
import { isSealedValue, undoubled } from "../sealed.js";
import {
  deepMergeBody,
  isDottedBodyKey,
  isPlainRecord,
  isSafePathKey,
  seedJsonReadBody,
  setDottedPath,
  setParts,
  validateJsonBody,
  type BodyValidationResult,
} from "./json-body.js";
import type { Dependency, Operation, Param } from "../types.js";

// Builds a concrete request from an operation and the caller's parameters. The last recorded
// request is the template (so defaults the site expects are kept); caller values, fresh
// generated values and resolved dependencies replace what changes.

export interface RuntimeRequest {
  operationId: string;
  origin: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Headers only the live page can fill (their recording was sealed): send through the page. */
  pageHeaders?: string[];
}

export interface RuntimeResponse {
  status: number;
  headers: Record<string, string>;
  /** Recorded successful response expects structured JSON, not a page. */
  expectsStructured?: boolean;
  json?: unknown;
  text?: string;
  url?: string;
  /** How the call differed from what was asked, e.g. a direct retry after the page failed. */
  notes?: string[];
}

export type Params = Record<string, unknown>;

/** Values for targets like `query:cursor` or `body:/variables/after`, set by pagination and dependency resolution. */
export const SET = "$set";

export function generate(kind: NonNullable<Param["generated"]>): string {
  if (kind === "uuid") return randomUUID();
  if (kind === "timestamp-ms") return String(Date.now());
  if (kind === "timestamp-s") return String(Math.floor(Date.now() / 1000));
  return randomBytes(12).toString("base64url");
}

export class MissingParams extends Error {
  constructor(
    operation: Operation,
    public readonly missing: string[],
  ) {
    super(missingMessage(operation, missing));
    this.name = "MissingParams";
  }
}

/** Which inputs are missing, the ones the operation declares, and how to pass them. */
function missingMessage(operation: Operation, missing: string[]): string {
  const names = missing.map(plainInputName);
  const declared = declaredInputs(operation).join(", ") || "none";
  return `${operation.id} needs: ${missing.join(", ")}. Declared inputs: ${declared}. Next: pass ${names.join(", ")} as call("${operation.id}", { ${names.map((name) => `${name}: …`).join(", ")} }).`;
}

function setPointer(target: unknown, pointer: string, value: unknown): unknown {
  const parts = pointer
    .split("/")
    .slice(1)
    .map((part) => (part === "*" ? "0" : part.replace(/~1/g, "/").replace(/~0/g, "~")));
  if (!parts.length) return value;
  if (parts.some((part) => !isSafePathKey(part))) return target;
  return setParts(target, parts, 0, value);
}

function lastSampleBody(operation: Operation): unknown {
  const raw = operation.samples[operation.samples.length - 1]?.requestBody;
  if (raw === undefined) return undefined;
  if (operation.requestBody?.form) return Object.fromEntries(new URLSearchParams(raw));
  return parseJson(raw);
}

function generatedTargets(operation: Operation): Map<string, NonNullable<Param["generated"]>> {
  const map = new Map<string, NonNullable<Param["generated"]>>();
  const signed = new Set([
    ...(operation.signing?.headers ?? []).map((h) => `header:${h}`),
    ...(operation.signing?.query ?? []).map((q) => `query:${q}`),
  ]);
  for (const dep of operation.dependencies)
    if (dep.source.kind === "generated" && !signed.has(dep.target))
      map.set(dep.target, dep.source.generator);
  return map;
}

/**
 * The GraphQL envelope: the recorded document (query, operationName, persisted-query extensions)
 * and the caller's variables. Variables come from `variables`, or from top-level params named
 * like a declared variable; a variable that never changed across recordings is filled in.
 */
export function graphqlPayload(
  operation: Operation,
  params: Params,
  consumed: Set<string>,
): Record<string, unknown> {
  consumed.add("variables");
  return {
    ...graphqlEnvelope(operation),
    variables: graphqlVariables(operation, params, consumed),
  };
}

/** The recorded call with the template's document, so a newer query wins over an old sample. */
function graphqlEnvelope(operation: Operation): Record<string, unknown> {
  const sample = lastSampleBody(operation) ?? lastSampleQuery(operation);
  const record = Array.isArray(sample) ? (sample[0] as unknown) : sample;
  const base: Record<string, unknown> = isRecord(record) ? { ...record } : {};
  const template = operation.graphql;
  if (template?.query) base.query = template.query;
  if (template?.operationName) base.operationName = template.operationName;
  if (template?.extensions) base.extensions = template.extensions;
  else if (typeof base.extensions === "string") base.extensions = parseJson(base.extensions);
  return base;
}

function graphqlVariables(
  operation: Operation,
  params: Params,
  consumed: Set<string>,
): Record<string, unknown> {
  const declared = operation.graphql?.variables ?? [];
  const variables: Record<string, unknown> = {};
  for (const variable of declared)
    if (variable.constant !== undefined) variables[variable.name] = variable.constant;
  if (isRecord(params.variables)) Object.assign(variables, params.variables);
  for (const { name } of declared) {
    if (params[name] === undefined || consumed.has(name)) continue;
    variables[name] = params[name];
    consumed.add(name);
  }
  return variables;
}

/** GET GraphQL keeps its envelope in the query string. */
function lastSampleQuery(operation: Operation): Record<string, unknown> | undefined {
  const url = operation.samples[operation.samples.length - 1]?.url;
  if (!url || operation.graphql?.variablesPath !== "query:variables") return undefined;
  try {
    const params = Object.fromEntries(new URL(url).searchParams);
    return Object.keys(params).length ? params : undefined;
  } catch {
    return undefined;
  }
}

function graphqlBody(operation: Operation, params: Params, consumed: Set<string>): unknown {
  return graphqlPayload(operation, params, consumed);
}

/** Writes a GET GraphQL call's envelope into the URL, as the site's client does. */
function graphqlQuery(operation: Operation, url: URL, params: Params, consumed: Set<string>): void {
  const payload = graphqlPayload(operation, params, consumed);
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    if (key === "variables" && isRecord(value) && !Object.keys(value).length) continue;
    url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
}

const isRecord = isPlainRecord;

function isJsonReadOperation(operation: Operation): boolean {
  return (
    operation.role === "read" &&
    operation.kind !== "graphql" &&
    !operation.match?.rpcMethod &&
    !operation.requestBody?.form &&
    !isMultipart(operation)
  );
}

function rpcBody(operation: Operation, params: Params, consumed: Set<string>): unknown {
  // JSON-RPC keeps its envelope (jsonrpc, method, id) and takes only the caller's params.
  const base = lastSampleBody(operation);
  const record = isRecord(base) ? base : {};
  const nested = isRecord(params.params) ? params.params : {};
  consumed.add("params");
  return { ...record, params: nested };
}

function mergeExplicitBody(base: unknown, incoming: unknown, deepMerge: boolean): unknown {
  if (!isRecord(base) || !isRecord(incoming)) return incoming;
  return deepMerge ? deepMergeBody(base, incoming) : { ...base, ...incoming };
}

function initialJsonBody(operation: Operation, isJsonRead: boolean): Record<string, unknown> {
  const recorded = operation.requestBody;
  const learned: Record<string, unknown> = { ...recorded?.defaults, ...recorded?.constants };
  return isJsonRead
    ? deepMergeBody(seedJsonReadBody(operation, lastSampleBody(operation)), learned)
    : learned;
}

function jsonBody(operation: Operation, params: Params, consumed: Set<string>): unknown {
  // Writes start empty (plus learned defaults/constants) so recordings are never replayed as mutations.
  // JSON reads also seed safe, non-sensitive structure from the last captured sample so nested
  // required objects/arrays survive minimal changed-input replays.
  const isJsonRead = isJsonReadOperation(operation);
  let body: unknown = initialJsonBody(operation, isJsonRead);
  if (params.body !== undefined) {
    consumed.add("body");
    body = mergeExplicitBody(body, params.body, isJsonRead);
  }
  if (!isRecord(body)) return body;
  topFields(operation, body, params, consumed, isJsonRead);
  if (isJsonRead) body = dottedFields(body, params, consumed);
  if ((operation.kind === "rest" || operation.kind === "action") && isRecord(body))
    restFields(body, params, consumed, isJsonRead);
  return body;
}

/** Top-level body fields can be passed directly: api.addToCart({ productId: 7 }). */
function topFields(
  operation: Operation,
  body: Record<string, unknown>,
  params: Params,
  consumed: Set<string>,
  deepMerge: boolean,
): void {
  const top = Object.keys((operation.requestBody?.schema.properties as object | undefined) ?? {});
  for (const key of top)
    if (params[key] !== undefined && !consumed.has(key)) {
      const incoming = params[key];
      body[key] =
        deepMerge && isRecord(body[key]) && isRecord(incoming)
          ? deepMergeBody(body[key] as Record<string, unknown>, incoming)
          : incoming;
      consumed.add(key);
    }
}

/** Nested dotted overrides for JSON reads: { "searchParameters.input": "desk" }. */
function dottedFields(
  body: Record<string, unknown>,
  params: Params,
  consumed: Set<string>,
): unknown {
  let current: unknown = body;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || consumed.has(key) || !isDottedBodyKey(key)) continue;
    current = setDottedPath(current, key, value);
    consumed.add(key);
  }
  return current;
}

/**
 * A REST write takes the caller's other fields too: a PATCH recorded with only `name` still
 * sets `price`. Unknown names never reach a GraphQL or RPC envelope.
 */
function restFields(
  body: Record<string, unknown>,
  params: Params,
  consumed: Set<string>,
  deepMerge: boolean,
): void {
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && !consumed.has(key) && !key.startsWith("$")) {
      body[key] =
        deepMerge && isRecord(body[key]) && isRecord(value)
          ? deepMergeBody(body[key] as Record<string, unknown>, value)
          : value;
      consumed.add(key);
    }
}

function bodyFor(operation: Operation, params: Params, consumed: Set<string>): unknown {
  if (operation.kind === "graphql") return graphqlBody(operation, params, consumed);
  if (operation.match?.rpcMethod) return rpcBody(operation, params, consumed);
  return jsonBody(operation, params, consumed);
}

const BOUNDARY = "----formBoundary7MA4YWxkTrZu0gW";

/** Multipart text fields; a file field's value is sent as a file with its own name. */
function multipartBody(body: Record<string, unknown>): string {
  const parts = Object.entries(body).map(([name, value]) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name.replace(/"/g, "%22")}"\r\n\r\n${text}\r\n`;
  });
  return parts.join("") + `--${BOUNDARY}--\r\n`;
}

function isMultipart(operation: Operation): boolean {
  return /multipart\/form-data/i.test(operation.requestBody?.mime ?? "");
}

function serializeBody(operation: Operation, body: unknown): string | undefined {
  if (body === undefined) return undefined;
  if (isMultipart(operation) && isRecord(body)) return multipartBody(body);
  if (operation.requestBody?.form)
    return new URLSearchParams(
      Object.entries(body as Record<string, unknown>).map(([k, v]) => [
        k,
        typeof v === "string" ? v : JSON.stringify(v),
      ]),
    ).toString();
  return typeof body === "string" ? body : JSON.stringify(body);
}

type Resolved = { value?: string; missing?: boolean; page?: boolean };

interface Inputs {
  params: Params;
  sets: Params;
  generated: Map<string, NonNullable<Param["generated"]>>;
}

function givenValue(param: Param, inputs: Inputs): string | undefined {
  const target = `${param.in}:${param.name}`;
  const value = inputs.sets[target] ?? inputs.params[param.name];
  if (value !== undefined && value !== null) return String(value);
  const made = inputs.generated.get(target) ?? param.generated;
  return made ? generate(made) : undefined;
}

function explicitNull(param: Param, inputs: Inputs): boolean {
  const target = `${param.in}:${param.name}`;
  return !(target in inputs.sets) && inputs.params[param.name] === null;
}

function paramValue(operation: Operation, param: Param, inputs: Inputs): Resolved {
  // An explicit null is never silently replaced by a recorded example: a required field is a
  // missing-required-field error, while an optional one is simply left out.
  if (explicitNull(param, inputs)) return { missing: Boolean(param.required) };
  const given = givenValue(param, inputs);
  if (given !== undefined) return { value: given };
  const target = `${param.in}:${param.name}`;
  const source = operation.dependencies.find((dep) => dep.target === target)?.source;
  // Fresh values come from the producing operation (resolved by the caller) or the session.
  // A cursor fed by this same operation's previous page is absent on the first page.
  const ownPage = source?.kind === "response" && source.operationId === operation.id;
  if (source && source.kind !== "generated" && !ownPage)
    return { missing: source.kind === "response" };
  return fallbackValue(param, operation);
}

/** The paging param's first page: offset 0, page 1, no cursor. */
function firstPage(param: Param, operation: Operation | undefined): Resolved | undefined {
  const paging = operation?.pagination;
  if (paging?.param !== `${param.in}:${param.name}`) return undefined;
  if (paging.style === "offset") return { value: "0" };
  return paging.style === "page" ? { value: "1" } : {};
}

function queryOrBodyFallback(param: Param, operation?: Operation): Resolved {
  if (param.constant !== undefined) return { value: param.constant };
  // A credential-named query value is never replayed from an older model either.
  if (param.in === "query" && SECRET_QUERY_PARAM.test(param.name))
    return { missing: Boolean(param.required) };
  // An optional input the caller left out is sent as the site sent it.
  if (param.default !== undefined) return { value: param.default };
  const example = readExampleValue(param, operation);
  if (example !== undefined) return { value: example };
  const first = firstPage(param, operation);
  if (first) return first;
  // A page number is semantic, not recorded: the first page is safe.
  if (param.in === "query" && /^(page|pageNum|pageNumber)$/i.test(param.name) && param.required)
    return { value: "1" };
  // No recorded values: a missing required parameter must be supplied by the caller.
  return { missing: Boolean(param.required) };
}

/** What to send when nobody passed a value and nothing produces one. */
function fallbackValue(param: Param, operation?: Operation): Resolved {
  // Values that belong to the user's session (CSRF tokens, auth headers) are never replayed from a
  // recording: the transport reads them from the live tab, its cookies or the site's own calls.
  if (param.in !== "header") return queryOrBodyFallback(param, operation);
  return isSessionSecretHeader(param.name) ? {} : headerFallback(param);
}

/**
 * A read learned before defaults were kept still has the captured example. Replay it when the
 * caller passes nothing, so a required search word does not make every read fail; never a
 * secret-shaped value, never for a write, and never a recorded page or cursor.
 */
function readExampleValue(param: Param, operation?: Operation): string | undefined {
  if (operation?.role !== "read" || param.in !== "query" || !param.examples?.length)
    return undefined;
  if (SEMANTIC_PAGING_PARAM.test(param.name) || SECRET_QUERY_PARAM.test(param.name))
    return undefined;
  const example = String(param.examples[0]);
  return isSealedValue(example) ? undefined : example;
}

const SEMANTIC_PAGING_PARAM =
  /^(page|page_?num(ber)?|offset|skip|cursor|after|before|start|start_?index|first|last)$/i;

/**
 * A header is never the caller's to supply: the recorded value is replayed, and the page or
 * session fills what it owns. A sealed handle or a redacted value is never replayed: the page
 * sends the real one, so the call needs the page transport.
 */
function headerFallback(param: Param): Resolved {
  if (isTelemetryHeader(param.name)) return {};
  const recorded = param.constant ?? param.examples?.[0];
  if (recorded === undefined) return {};
  const value = undoubled(String(recorded));
  if (isSealedValue(value)) return { page: true };
  if (/^(<\w+>|\[session\])$/.test(value)) return {};
  return { value };
}

function isSigned(operation: Operation, param: Param): boolean {
  if (param.derived) return true;
  const signing = operation.signing;
  if (!signing) return false;
  if (param.in === "header") return signing.headers.includes(param.name);
  return param.in === "query" && signing.query.includes(param.name);
}

interface Parts {
  path: string;
  url: URL;
  headers: Record<string, string>;
  missing: string[];
  pageHeaders: string[];
}

/** The query fields a GraphQL GET builds from its envelope (graphqlQuery), not raw inputs. */
function isGraphqlEnvelope(operation: Operation, param: Param): boolean {
  return (
    operation.kind === "graphql" &&
    operation.method === "GET" &&
    param.in === "query" &&
    /^(variables|extensions|operationName)$/.test(param.name)
  );
}

/** Filled by signing or the GraphQL envelope: never replayed or asked for. */
const notAnInput = (operation: Operation, param: Param) =>
  isSigned(operation, param) || isGraphqlEnvelope(operation, param);

function applyParams(operation: Operation, inputs: Inputs, consumed: Set<string>): Parts {
  const parts: Parts = {
    path: operation.path,
    url: new URL(operation.origin),
    headers: {},
    missing: [],
    pageHeaders: [],
  };
  for (const param of operation.params) {
    consumed.add(param.name);
    if (notAnInput(operation, param)) continue;
    const { value, missing, page } = paramValue(operation, param, inputs);
    if (page) parts.pageHeaders.push(param.name);
    if (value === undefined) {
      if (missing) parts.missing.push(`${param.in}:${param.name}`);
    } else if (param.in === "path")
      parts.path = parts.path.replace(`{${param.name}}`, encodeURIComponent(value));
    else if (param.in === "query") parts.url.searchParams.set(param.name, value);
    else if (param.in === "header") parts.headers[param.name] = value;
  }
  const field = operation.match?.field;
  if (field?.in === "query") parts.url.searchParams.set(field.name, field.value);
  return parts;
}

function buildBody(operation: Operation, inputs: Inputs, consumed: Set<string>): unknown {
  const hasBody =
    operation.method !== "GET" &&
    (operation.requestBody || operation.samples.some((s) => s.requestBody !== undefined));
  let body = hasBody ? bodyFor(operation, inputs.params, consumed) : undefined;
  for (const [target, value] of Object.entries(inputs.sets))
    if (target.startsWith("body:")) {
      const path = target.slice(5);
      body = path.startsWith("/")
        ? setPointer(body, path, value)
        : setDottedPath(body, path, value);
    }
  for (const [target, kind] of inputs.generated)
    if (target.startsWith("body:") && !(target in inputs.sets))
      body = setPointer(body, target.slice(5), generate(kind));
  return body;
}

/** Leftover caller values become query parameters on GETs; `$set` query targets always do. */
function extraQuery(operation: Operation, url: URL, inputs: Inputs, consumed: Set<string>): void {
  if (operation.method === "GET")
    for (const [key, value] of Object.entries(inputs.params))
      if (!consumed.has(key) && value !== undefined) url.searchParams.set(key, String(value));
  for (const [target, value] of Object.entries(inputs.sets))
    if (target.startsWith("query:") && !url.searchParams.has(target.slice(6)))
      url.searchParams.set(target.slice(6), String(value));
}

function contentType(operation: Operation, headers: Record<string, string>): void {
  const mime = operation.requestBody?.mime;
  if (mime && isMultipart(operation))
    headers["content-type"] = `multipart/form-data; boundary=${BOUNDARY}`;
  else if (mime)
    headers["content-type"] = mime + (operation.requestBody?.form ? ";charset=UTF-8" : "");
}

/** Session-derived headers (a sealed CSRF token): only the live page fills them. */
function sessionHeaders(operation: Operation): string[] {
  return operation.params
    .filter((param) => param.in === "header" && param.derived === "session")
    .map((param) => param.name);
}

function bodyValidationIssues(
  operation: Operation,
  body: unknown,
): BodyValidationResult | undefined {
  if (operation.method === "GET" || !isJsonReadOperation(operation) || body === undefined)
    return undefined;
  const result = validateJsonBody(operation, body);
  return result.issues.length ? result : undefined;
}

/** Builds the request; `missing` lists required inputs nobody supplied, for dependency resolution. */
export function buildRequest(
  operation: Operation,
  params: Params = {},
): { request: RuntimeRequest; missing: string[]; bodyIssues?: BodyValidationResult } {
  const sets = (params[SET] ?? {}) as Params;
  const inputs: Inputs = { params, sets, generated: generatedTargets(operation) };
  const consumed = new Set<string>([SET]);
  const { path, url, headers, missing, pageHeaders } = applyParams(operation, inputs, consumed);
  const body = buildBody(operation, inputs, consumed);
  if (operation.kind === "graphql" && operation.method === "GET")
    graphqlQuery(operation, url, params, consumed);
  extraQuery(operation, url, inputs, consumed);
  url.pathname = path;
  contentType(operation, headers);
  const href = typeof sets.$url === "string" ? sets.$url : url.href;
  const request: RuntimeRequest = {
    operationId: operation.id,
    origin: operation.origin,
    method: operation.method,
    url: href,
    headers,
  };
  const page = [...pageHeaders, ...sessionHeaders(operation)];
  if (page.length) request.pageHeaders = page;
  const serialized = serializeBody(operation, body);
  if (serialized !== undefined && operation.method !== "GET") request.body = serialized;
  const bodyIssues = bodyValidationIssues(operation, body);
  return {
    request,
    missing: missing.filter((target) => !(target in sets)),
    ...(bodyIssues ? { bodyIssues } : {}),
  };
}

/** The dependency that can supply a missing input, if it comes from another operation's response. */
export function dependencyFor(
  operation: Operation,
  target: string,
):
  | (Dependency & { source: { kind: "response"; operationId: string; pointer: string } })
  | undefined {
  const dep = operation.dependencies.find(
    (d) =>
      d.target === target && d.source.kind === "response" && d.source.operationId !== operation.id,
  );
  return dep as never;
}
