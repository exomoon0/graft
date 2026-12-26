import { markPersistedHash } from "./persisted-hash.js";
import { SECRET_QUERY_PARAM, readSegment } from "../request-words.js";
import { documentShape } from "./html.js";
import { isTelemetry, type Classified } from "../filter.js";
import { withoutHandles } from "../op-hygiene.js";
import { isSessionSecretHeader, withoutSessionValues } from "../session-headers.js";
import type { Exchange, GraphqlVariable, Operation, Param } from "../types.js";
import {
  ACTION_FIELDS,
  actionField,
  graphqlCall,
  parseRequestBody,
  responseJson,
  rpcMethod,
  type GraphqlCall,
  type ParsedBody,
} from "./bodies.js";
import { bodyConstants } from "./body-constants.js";
import { constantOrDefault, inputExamples, inputSchema, splitBodyConstants } from "./inputs.js";
import { inferSchema, shapeKey, similarity } from "./schema.js";
import { camel, singular, templatePaths, type SegmentKind } from "./templates.js";
import { isSealedValue, scrubPlaceholders, undoubled } from "../sealed.js";

// Groups exchanges into operations: one per method and path template, split further by GraphQL
// operation, JSON-RPC method, action field, or a response shape that differs by a parameter.

export interface Member {
  exchange: Exchange;
  pathValues: Record<string, string>;
  body?: ParsedBody;
  graphql?: GraphqlCall;
  json?: unknown;
}

export interface Group {
  key: string;
  origin: string;
  method: string;
  template: string;
  pathParams: { name: string; kind: SegmentKind }[];
  kind: Operation["kind"];
  match?: Operation["match"];
  auth: boolean;
  members: Member[];
}

export interface Grouped {
  groups: Group[];
  documents: {
    template: string;
    origin: string;
    pathParams: { name: string; kind: SegmentKind }[];
    member: Member;
  }[];
  channels: Exchange[];
}

function discriminator(member: Member): {
  kind: Operation["kind"];
  key: string;
  match?: Operation["match"];
} {
  if (member.graphql) {
    const graphql: { operationName?: string; hash?: string } = {};
    if (member.graphql.operationName) graphql.operationName = member.graphql.operationName;
    else if (member.graphql.hash) graphql.hash = member.graphql.hash;
    return {
      kind: "graphql",
      key: `gql:${graphql.operationName ?? graphql.hash ?? (member.graphql.field ? `field:${member.graphql.field}` : "anonymous")}`,
      match: { graphql },
    };
  }
  const rpc = rpcMethod(member.body);
  if (rpc) return { kind: "jsonrpc", key: `rpc:${rpc}`, match: { rpcMethod: rpc } };
  const field = actionField(member.exchange, member.body);
  if (field)
    return {
      kind: "action",
      key: `field:${field.in}:${field.name}=${field.value}`,
      match: { field },
    };
  return { kind: "rest", key: "" };
}

export function groupExchanges(kept: Classified[], templates: string[] = []): Grouped {
  // Beacons that got past the filter (a live capture, a hand-built list) never become operations.
  const api = kept.filter(
    (item) =>
      (item.category === "api" && !isTelemetry(item.exchange, new URL(item.exchange.url))) ||
      item.category === "auth" ||
      item.category === "document",
  );
  const templated = templatePaths(
    api.map(({ exchange, category }) => ({
      url: exchange.url,
      ...(exchange.pageUrl ? { pageUrl: exchange.pageUrl } : {}),
      ...(exchange.pageTitle ? { pageTitle: exchange.pageTitle } : {}),
      shape:
        category === "document"
          ? documentShape(exchange.responseBody ?? "")
          : shapeKey(responseJson(exchange)),
    })),
    templates,
  );
  const groups = new Map<string, Group>();
  const documents: Grouped["documents"] = [];
  api.forEach(({ exchange, category }, index) => {
    const path = templated[index] as (typeof templated)[number];
    const url = new URL(exchange.url);
    const member: Member = {
      exchange,
      pathValues: Object.fromEntries(path.params.map((param) => [param.name, param.value])),
    };
    const pathParams = path.params.map(({ name, kind }) => ({ name, kind }));
    if (category === "document") {
      documents.push({ template: path.template, origin: url.origin, pathParams, member });
      return;
    }
    const body = parseRequestBody(exchange);
    if (body) member.body = body;
    const graphql = graphqlCall(exchange, body);
    if (graphql) member.graphql = graphql;
    const json = responseJson(exchange);
    if (json !== undefined) member.json = json;
    const which = discriminator(member);
    const key = `${exchange.method} ${url.origin}${path.template} ${which.key}`;
    const group = groups.get(key) ?? {
      key,
      origin: url.origin,
      method: exchange.method,
      template: path.template,
      pathParams,
      kind: which.kind,
      ...(which.match ? { match: which.match } : {}),
      auth: category === "auth",
      members: [],
    };
    group.members.push(member);
    groups.set(key, group);
  });
  const channels = kept.filter((item) => item.category === "channel").map((item) => item.exchange);
  return { groups: [...groups.values()].flatMap(splitByShape), documents, channels };
}

/**
 * One endpoint answering in clearly different shapes (`/api?type=user` vs `?type=order`)
 * becomes one operation per shape when a query parameter tells them apart.
 */
export function splitByShape(group: Group): Group[] {
  if (group.kind !== "rest" || group.members.length < 4) return [group];
  const clusters: { shape: string; members: Member[] }[] = [];
  for (const member of group.members) {
    const shape = shapeKey(member.json);
    const cluster = clusters.find((item) => similarity(item.shape, shape) >= 0.3);
    if (cluster) cluster.members.push(member);
    else clusters.push({ shape, members: [member] });
  }
  if (clusters.length < 2 || clusters.some((cluster) => cluster.members.length < 2)) return [group];
  const separator = separatingParam(clusters.map((cluster) => cluster.members));
  if (!separator) return [group];
  return clusters.map((cluster) => {
    const value = new URL(cluster.members[0]?.exchange.url ?? "").searchParams.get(separator) ?? "";
    return {
      ...group,
      key: `${group.key} field:query:${separator}=${value}`,
      kind: "action",
      match: { field: { in: "query", name: separator, value } },
      members: cluster.members,
    };
  });
}

function separatingParam(clusters: Member[][]): string | undefined {
  const first = clusters[0]?.[0];
  if (!first) return undefined;
  for (const name of new URL(first.exchange.url).searchParams.keys()) {
    const values = clusters.map(
      (members) => new Set(members.map((m) => new URL(m.exchange.url).searchParams.get(name))),
    );
    const single = values.every((set) => set.size === 1 && !set.has(null));
    const distinct = new Set(values.map((set) => [...set][0])).size === clusters.length;
    if (single && distinct) return name;
  }
  return undefined;
}

// Authorization is no longer a "standard" trivially-repeatable header: it is recorded as a
// session-derived header param (never its value), so a replayed GraphQL/REST call knows the
// live page must supply it and the engine's page call carries it from the site's own traffic.
const STANDARD_HEADERS =
  /^(accept|accept-language|accept-encoding|content-type|content-length|user-agent|referer|origin|cookie|host|connection|cache-control|pragma|priority|dnt|te|upgrade-insecure-requests|if-none-match|if-modified-since|sec-.*|x-forwarded-.*)$/;

/**
 * Telemetry, tracing, correlation and client-hint headers: fresh on every request or describing
 * the device, never something a caller knows. They are never inputs.
 */
export const TELEMETRY_HEADERS =
  /^(sentry-trace|baggage|traceparent|tracestate|request-id|x-request-id|x-correlation-id|x-client-request-id|x-[a-z0-9-]*trace-id|x-[a-z0-9-]*network-log-link|x-b3-[a-z-]+|b3|x-amzn-trace-id|x-cloud-trace-context|x-datadog-[a-z-]+|newrelic|x-newrelic-id|ect|rtt|downlink|dpr|viewport-width|width|device-memory|save-data|sec-ch-[a-z-]+)$/i;

export function isTelemetryHeader(name: string): boolean {
  return TELEMETRY_HEADERS.test(name);
}

function stringSchema(values: string[], name = "", slug = false): Param["schema"] {
  if (values.every((value) => /^-?\d+$/.test(value))) return { type: "integer" };
  if (values.every((value) => /^-?\d+(\.\d+)?$/.test(value))) return { type: "number" };
  if (values.every((value) => value === "true" || value === "false")) return { type: "boolean" };
  return inputSchema(inferSchema(values), name, values, slug);
}

function collectParams(
  location: "query" | "header",
  lists: [string, string][][],
  total: number,
  role: Operation["role"],
): Param[] {
  const values = new Map<string, string[]>();
  for (const list of lists)
    for (const [name, value] of list) values.set(name, [...(values.get(name) ?? []), value]);
  return [...values.entries()].map(([name, list]) => {
    const presence = lists.filter((pairs) => pairs.some(([key]) => key === name)).length;
    // A sign-in or anti-forgery header comes from the live session at call time. Its recorded
    // values are never kept: no example, no constant.
    if (location === "header" && isSessionSecretHeader(name))
      return {
        name,
        in: location,
        required: presence === total,
        schema: { type: "string" },
        derived: "session",
      };
    const secretQuery = location === "query" && SECRET_QUERY_PARAM.test(name);
    const param: Param = {
      name,
      in: location,
      required: presence === total,
      schema: stringSchema(list, name),
      ...(secretQuery ? {} : { examples: inputExamples(list) }),
    };
    if (location === "query") queryFallback(param, list, total, presence, role);
    else headerFallbackParam(param, list);
    return param;
  });
}

/**
 * A learned read replays with the values it was recorded with when the caller passes none: a
 * search box's word, a list's page size, an API's one-shot format flag. A single captured sample
 * is still a real example, and rung-0 replay must not fail asking for it. Writes and account
 * changes keep their required inputs, paging stays semantic, and never a secret.
 */
function queryFallback(
  param: Param,
  list: string[],
  total: number,
  presence: number,
  role: Operation["role"],
): void {
  if (SEMANTIC_PAGING.test(param.name) || SECRET_QUERY_PARAM.test(param.name)) return;
  if (fallbackFromRecording(param, list, total, presence, role)) return;
  if (role !== "read" || param.constant !== undefined || param.default !== undefined) return;
  const value = list[0];
  if (value === undefined || isSealedValue(value)) return;
  param.default = value;
  param.required = false;
}

/**
 * A value recorded the same every time becomes the replay default. A sealed handle or a redaction
 * marker is not something the site sent in the clear, so it fills nothing; either way a single
 * recorded value settles the fallback.
 */
function fallbackFromRecording(
  param: Param,
  list: string[],
  total: number,
  presence: number,
  role: Operation["role"],
): boolean {
  const sameValue = new Set(list).size === 1 && presence === total;
  if (!sameValue || !(total >= 2 || role === "read")) return false;
  const recorded = replayableValue(list[0]);
  if (recorded !== undefined) constantOrDefault(param, recorded);
  return true;
}

/** A header the page sent with one value (a platform flag, a schema name) is replayed as is. */
function headerFallbackParam(param: Param, list: string[]): void {
  if (param.constant === undefined && new Set(list).size === 1 && !isSealedValue(list[0]))
    param.constant = list[0] as string;
  param.required = false;
}

/** A recorded value a site actually sent in the clear; a handle or redaction marker is not. */
function replayableValue(value: string | undefined): string | undefined {
  if (value === undefined || isSealedValue(value)) return undefined;
  return value;
}

/** Paging is semantic: a recorded page number or cursor must never become the first page. */
const SEMANTIC_PAGING =
  /^(page|page_?num(ber)?|offset|skip|cursor|after|before|start|start_?index|first|last)$/i;

function params(group: Group, skipQuery: Set<string>, role: Operation["role"]): Param[] {
  const total = group.members.length;
  const path: Param[] = group.pathParams.map(({ name, kind }) => {
    const values = group.members.map((member) => member.pathValues[name] ?? "");
    const param: Param = {
      name,
      in: "path",
      required: true,
      schema:
        kind === "integer"
          ? { type: "integer" }
          : kind === "uuid"
            ? { type: "string", format: "uuid" }
            : stringSchema(values, name, kind === "slug"),
      examples: inputExamples(values),
    };
    markPersistedHash(param, group.template, group.members);
    return param;
  });
  const query = collectParams(
    "query",
    group.members.map((m) =>
      [...new URL(m.exchange.url).searchParams].filter(([key]) => !skipQuery.has(key)),
    ),
    total,
    role,
  );
  const headers = collectParams(
    "header",
    group.members.map((m) =>
      Object.entries(m.exchange.requestHeaders)
        .filter(([key]) => !STANDARD_HEADERS.test(key) && !isTelemetryHeader(key))
        // Early and late capture can both record a header ("web, web"): keep one copy.
        .map(([key, value]) => [key, undoubled(value)] as [string, string]),
    ),
    total,
    role,
  );
  return [...path, ...query, ...headers];
}

// Default to write. A request is a read only when it is provably safe: a GET/HEAD whose path
// does not change state, a GraphQL query, a read-shaped RPC method, or a read-shaped final path
// segment (search, query, list, fetch...). Anything uncertain is an action: a missed read costs
// one page fallback, while a passed write can delete or buy something.
const STATE_CHANGING_PATH =
  /(^|\/)(logout|signout|sign-out|unsubscribe|delete|remove|destroy|archive|block|mute|like|unlike|follow|unfollow|vote|report|send|submit|create|update|edit|save|add|checkout|order|buy|pay|purchase|book|reserve|cancel|refund|invite|accept|reject|approve|join|leave|upload|post|comment|reply|message|share|subscribe)(\/|$)/i;
const READ_RPC =
  /(^|\.)(get|list|search|query|find|fetch|read|view|lookup|check|status|info|describe)(\.|$)/i;

function lastSegment(template: string): string {
  try {
    return new URL(template, "https://x").pathname.split("/").filter(Boolean).at(-1) ?? "";
  } catch {
    return "";
  }
}

function role(group: Group): Operation["role"] {
  if (group.auth) return "auth";
  const graphql = group.members[0]?.graphql;
  if (graphql) return graphql.type === "mutation" ? "action" : "read";
  const rpc = group.match?.rpcMethod;
  if (rpc) return READ_RPC.test(rpc) ? "read" : "action";
  if (group.method === "GET" || group.method === "HEAD") {
    return STATE_CHANGING_PATH.test(group.template) ? "action" : "read";
  }
  return bodyReadRole(group);
}

/** A POST is a read when its last segment says so, or it only ever answers a list. */
function bodyReadRole(group: Group): Operation["role"] {
  if (readSegment(lastSegment(group.template))) return "read";
  return listReadPost(group) ? "read" : "action";
}

const WRITE_BODY =
  /"(action|mutation|op|operation|intent|command)"\s*:\s*"(delete|remove|create|update|add|save|submit|send|buy|pay|cancel)|"(password|card_?number|cvv|payment)"/i;
const LIST_KEYS =
  /^(items|results|releases|data|entries|records|hits|list|rows|nodes|edges|products|posts|events|docs)$/i;

/** True for a JSON value that is a list, or an envelope carrying one non-empty list. */
function listLike(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, item]) => LIST_KEYS.test(key) && Array.isArray(item) && item.length > 0,
  );
}

/**
 * A POST that only asks for a page of results (a search or discovery feed with filters in its
 * body): every sample answers with a list, and neither its path nor its body names a write.
 */
function listReadPost(group: Group): boolean {
  if (group.method !== "POST" || STATE_CHANGING_PATH.test(group.template)) return false;
  if (!group.members.length) return false;
  return group.members.every(
    (member) =>
      member.exchange.status < 400 &&
      listLike(member.json) &&
      queryBody(member.exchange.requestBody ?? ""),
  );
}

const QUERY_KEY =
  /^(page|size|limit|offset|cursor|after|before|first|last|sort|order|slice|filters?|facets?|category|categories|tags?|genre|query|q|term|search|keywords?|from|to|start|end|range|lang|locale|region|geo|location|format|fields|include|type|kind|view|mode|count|per_?page|page_?size)/i;

/** A body that reads like a query: most of its fields are filters, paging or sorting. */
function queryBody(body: string): boolean {
  if (WRITE_BODY.test(body)) return false;
  let value: unknown;
  try {
    value = JSON.parse(body || "{}");
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length) return true;
  const queryKeys = keys.filter((key) => QUERY_KEY.test(key)).length;
  return queryKeys * 2 >= keys.length;
}

function responses(group: Group): Operation["responses"] {
  const byStatus = new Map<number, Member[]>();
  for (const member of group.members)
    byStatus.set(member.exchange.status, [...(byStatus.get(member.exchange.status) ?? []), member]);
  const result: Operation["responses"] = {};
  for (const [status, members] of [...byStatus.entries()].sort((a, b) => a[0] - b[0])) {
    const mime =
      (
        members[0]?.exchange.responseMime ??
        members[0]?.exchange.responseHeaders["content-type"] ??
        ""
      ).split(";")[0] || "application/json";
    const json = members.map((member) => member.json).filter((value) => value !== undefined);
    result[String(status)] = json.length ? { mime, schema: inferSchema(json) } : { mime };
  }
  return result;
}

function requestBody(group: Group): Operation["requestBody"] {
  const bodies = group.members
    .map((member) => member.body)
    .filter((body): body is ParsedBody => !!body);
  if (!bodies.length) return undefined;
  const first = bodies[0] as ParsedBody;
  const values = bodies.map((body) => body.value).filter((value) => value !== undefined);
  const body: NonNullable<Operation["requestBody"]> = {
    mime: first.mime,
    schema: values.length ? inferSchema(values) : {},
  };
  if (first.form) body.form = true;
  // A GraphQL or JSON-RPC envelope (query, operationName, jsonrpc) is never the caller's.
  const recorded = bodyConstants(values);
  const envelope = group.kind === "graphql" || group.kind === "jsonrpc";
  const { constants, defaults } = envelope
    ? { constants: recorded, defaults: undefined }
    : splitBodyConstants(recorded);
  if (constants) body.constants = constants;
  if (defaults) body.defaults = defaults;
  if (first.files?.length) addFileFields(body.schema, first.files);
  return body;
}

/** Multipart file parts are binary strings, whatever text a recording kept of them. */
function addFileFields(schema: Param["schema"], files: string[]): void {
  const properties = (schema.properties ??= {}) as Record<string, Param["schema"]>;
  for (const name of files) properties[name] = { type: "string", format: "binary" };
}

function graphqlTemplate(group: Group): Operation["graphql"] {
  const calls = group.members
    .map((member) => member.graphql)
    .filter((call): call is GraphqlCall => !!call);
  const call = calls.at(-1);
  if (!call) return undefined;
  const template: NonNullable<Operation["graphql"]> = { variablesPath: call.variablesPath };
  // The latest document wins when a site changed its query between recordings.
  if (call.query) template.query = call.query;
  if (call.hash) template.hash = call.hash;
  if (call.operationName) template.operationName = call.operationName;
  else if (call.field) template.field = call.field;
  const extensions = invariant(calls.map((item) => item.extensions));
  if (extensions && typeof extensions === "object")
    template.extensions = extensions as Record<string, unknown>;
  const variables = graphqlVariables(calls);
  if (variables.length) template.variables = variables;
  return template;
}

/** GraphQL `variables` is an object, also when a persisted GET sent it as JSON text or not at all. */
export function variablesSchema(calls: readonly (GraphqlCall | undefined)[]): Param["schema"] {
  const records = calls
    .map((call) => call?.variables)
    .filter((value) => !!value && typeof value === "object" && !Array.isArray(value));
  const schema = records.length ? inferSchema(records) : {};
  return schema.type === "object" ? schema : { type: "object", properties: {} };
}

/** The one value every recording had, or undefined when they differ or any is missing. */
function invariant(values: unknown[]): unknown {
  if (!values.length || values.some((value) => value === undefined)) return undefined;
  const first = JSON.stringify(values[0]);
  return values.every((value) => JSON.stringify(value) === first) ? values[0] : undefined;
}

/**
 * One entry per top-level variable seen. A variable that had the same value in two or more
 * recordings is a constant; one whose name or value looks like a secret is never kept.
 */
export function graphqlVariables(calls: readonly GraphqlCall[]): GraphqlVariable[] {
  const records = calls.map((call) =>
    call.variables && typeof call.variables === "object" && !Array.isArray(call.variables)
      ? (call.variables as Record<string, unknown>)
      : {},
  );
  const names = [...new Set(records.flatMap((record) => Object.keys(record)))];
  return names.map((name) => {
    const values = records.filter((record) => name in record).map((record) => record[name]);
    const secret = PASSWORD_KEY.test(name) || SECRET_VARIABLE.test(name);
    const variable: GraphqlVariable = {
      name,
      required: values.length === records.length,
      schema: inferSchema(values),
    };
    if (!secret) {
      const constant = records.length >= 2 ? invariant(values) : undefined;
      if (constant !== undefined && values.length === records.length) variable.constant = constant;
      variable.examples = [...new Map(values.map((v) => [JSON.stringify(v), v])).values()].slice(
        0,
        3,
      );
    }
    return variable;
  });
}

const SECRET_VARIABLE = /token|secret|password|csrf|xsrf|session|api_?key|authorization/i;

const PASSWORD_KEY =
  /^(password|passwd|pwd|pass|otp|pin|cvv|cvc|card_?number|new_?password|current_?password)$/i;
const SAMPLE_SECRET_KEY =
  /token|secret|password|passwd|pwd|csrf|xsrf|session|api[-_]?key|authorization|signature|^key$/i;

/** Samples double as request templates; passwords, tokens and card numbers are never kept. */
function withoutPasswords(body: string): string {
  const scrub = (key: string) => PASSWORD_KEY.test(key) || SAMPLE_SECRET_KEY.test(key);
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return body;
    const copy = { ...(value as Record<string, unknown>) };
    for (const key of Object.keys(copy)) if (scrub(key)) copy[key] = "";
    return JSON.stringify(copy);
  } catch {
    if (!body.includes("=")) return body;
    const params = new URLSearchParams(body);
    for (const key of [...params.keys()]) if (scrub(key)) params.set(key, "");
    return params.toString();
  }
}

function sampleUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const [name, value] of [...url.searchParams]) {
      if (SECRET_QUERY_PARAM.test(name))
        url.searchParams.set(name, isSealedValue(value) ? value : "<redacted>");
    }
    return scrubPlaceholders(url.href);
  } catch {
    return scrubPlaceholders(raw);
  }
}

export function buildOperation(group: Group): Operation {
  const skipQuery = new Set<string>();
  if (group.kind === "graphql")
    ["query", "operationName", "extensions"].forEach((key) => skipQuery.add(key));
  if (group.match?.field?.in === "query") skipQuery.add(group.match.field.name);
  const operationRole = role(group);
  const operation: Operation = {
    id: "",
    method: group.method,
    origin: group.origin,
    path: group.template,
    kind: group.kind,
    params: params(group, skipQuery, operationRole),
    responses: responses(group),
    role: operationRole,
    security: [],
    dependencies: [],
    confidence: 0,
    bucket: "low",
    flags: [],
    sampleCount: group.members.length,
    sources: [...new Set(group.members.map((m) => m.exchange.source))],
    pageUrls: [
      ...new Set(
        group.members.map((m) => m.exchange.pageUrl).filter((url): url is string => !!url),
      ),
    ].slice(0, 5),
    samples: group.members.slice(0, 5).map(({ exchange }) => ({
      url: sampleUrl(exchange.url),
      method: exchange.method,
      status: exchange.status,
      requestHeaders: Object.fromEntries(
        Object.entries(withoutSessionValues(exchange.requestHeaders)).map(([name, value]) => [
          name,
          scrubPlaceholders(value),
        ]),
      ),
      ...(exchange.requestBody !== undefined
        ? { requestBody: scrubPlaceholders(withoutPasswords(exchange.requestBody)) }
        : {}),
      ...(exchange.responseBody !== undefined && !exchange.responseBase64
        ? { responseBody: scrubPlaceholders(exchange.responseBody.slice(0, 200_000)) }
        : {}),
      ...(exchange.pageUrl ? { pageUrl: scrubPlaceholders(exchange.pageUrl) } : {}),
    })),
  };
  if (group.match) operation.match = group.match;
  const steps = stepsOf(group);
  if (steps.length) operation.steps = steps;
  const body = requestBody(group);
  if (body) operation.requestBody = body;
  const graphql = graphqlTemplate(group);
  if (graphql) operation.graphql = graphql;
  if (group.kind === "graphql") objectVariables(operation, group);
  operation.id = operationName(operation);
  return operation;
}

/** The `variables` input of a GraphQL operation, query string or body, is an object schema. */
function objectVariables(operation: Operation, group: Group): void {
  const schema = variablesSchema(group.members.map((member) => member.graphql));
  for (const param of operation.params)
    if (param.in === "query" && param.name === "variables") {
      param.schema = schema;
      delete param.constant;
      delete param.default;
    }
  const properties = operation.requestBody?.schema.properties as
    Record<string, Param["schema"]> | undefined;
  if (properties && "variables" in properties) properties.variables = schema;
}

const VERBS: Record<string, string> = {
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

/** Names from what tells an operation apart: its GraphQL name, RPC method or action field. */
function matchedName(operation: Operation): string | undefined {
  const graphql = graphqlName(operation);
  if (graphql) return graphql;
  if (operation.match?.rpcMethod) return camel(operation.match.rpcMethod);
  const field = operation.match?.field;
  if (field) {
    if (ACTION_FIELDS.includes(field.name.toLowerCase())) return camel(field.value);
    const noun = operation.path
      .split("/")
      .filter((part) => part && !part.startsWith("{"))
      .pop();
    return camel(`get ${noun ?? ""} ${field.value}`);
  }
  return undefined;
}

/** A GraphQL operation's name, its persisted-query hash, or its first root field. */
function graphqlName(operation: Operation): string | undefined {
  const graphql = operation.graphql;
  if (!graphql) return undefined;
  if (graphql.operationName) return camel(graphql.operationName);
  if (graphql.hash) return "graphql" + graphql.hash.slice(0, 8);
  if (graphql.field) return camel(`${operation.role === "action" ? "" : "get "}${graphql.field}`);
  return undefined;
}

const PATH_NOISE = /^(api|v\d+(\.\d+)?|rest|public|internal|graphql|json)$/i;

function restVerb(operation: Operation, item: boolean, lastLiteral: string): string {
  if (operation.role === "auth") return "";
  const explicit = VERBS[operation.method];
  if (explicit) return explicit;
  if (item) return "get";
  const ok = Object.entries(operation.responses).find(([status]) => status.startsWith("2"))?.[1];
  return ok?.schema?.type === "array" || /s$/i.test(lastLiteral) ? "list" : "get";
}

/** The page steps that sent a group's requests, most common first. */
function stepsOf(group: Group): string[] {
  const counts = new Map<string, number>();
  for (const { exchange } of group.members)
    if (exchange.step) counts.set(exchange.step, (counts.get(exchange.step) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([step]) => step)
    .slice(0, 5);
}

/**
 * A write named after the control that sent it: 'click "Remove from Watch later"' gives
 * removeFromWatchLater. What the user clicked says what a write does better than its path.
 */
export function stepName(operation: Operation): string | undefined {
  if (operation.role !== "action") return undefined;
  const quoted = /"([^"]{2,60})"/.exec(operation.steps?.[0] ?? "")?.[1];
  const words = quoted?.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (!words || words.split(" ").length > 6) return undefined;
  const name = camel(words);
  return /^[a-z]/.test(name) ? name : undefined;
}

/** A readable operationId from what the operation does: listProducts, getProduct, searchItems. */
export function operationName(operation: Operation): string {
  const stepped = stepName(operation);
  if (stepped) return stepped;
  const matched = matchedName(operation);
  if (matched) return matched;
  const segments = withoutHandles(operation.path.split("/").filter(Boolean));
  const literals = dedupeUser(
    segments.filter((part) => !part.startsWith("{") && !PATH_NOISE.test(part)),
  );
  const item = (segments[segments.length - 1] ?? "").startsWith("{");
  const nouns = literals
    .slice(-2)
    .map((word, index, list) => (index === list.length - 1 && item ? singular(word) : word));
  const noun = nouns.join(" ") || "root";
  if (/search|query|find|suggest|autocomplete/i.test(noun)) return camel(noun);
  return camel(`${restVerb(operation, item, literals[literals.length - 1] ?? "")} ${noun}`);
}

/** "user user profile" reads as "user profile". */
function dedupeUser(literals: string[]): string[] {
  return literals.filter(
    (part, index) => !(part === "user" && /^users?$/i.test(literals[index - 1] ?? "")),
  );
}

/** Makes ids unique and applies renames from the overrides file. */
export function finalizeNames(operations: Operation[], renames: Record<string, string> = {}): void {
  const used = new Map<string, number>();
  for (const operation of operations) {
    let id = operation.id;
    const count = used.get(id) ?? 0;
    if (count) id = camel(`${id} ${operation.method.toLowerCase()}`) + (count > 1 ? count : "");
    used.set(operation.id, count + 1);
    operation.id = renames[id] ?? id;
  }
}
