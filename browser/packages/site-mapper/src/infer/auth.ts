import type { Dependency, Operation, SecurityScheme } from "../types.js";
import { isPlaceholderName } from "../sealed.js";
import { SECRET_QUERY_PARAM } from "../request-words.js";
import { isSessionSecretHeader } from "../session-headers.js";
import type { Member } from "./operations.js";

// Infers how the site authenticates: session cookies, bearer tokens (and where they come
// from, and what refreshes them), API keys, basic auth and CSRF tokens. Emitted as real
// OpenAPI security schemes and used by the runtime to make calls.

const API_KEY_HEADER =
  /^(x-)?(api[-_]?key|apikey|x-.*-key|api[-_]?token|auth[-_]?token|access[-_]?token|client[-_]?id|app[-_]?id|subscription-key|x-algolia-api-key|x-algolia-application-id)$/i;
const API_KEY_QUERY =
  /^(key|api[-_]?key|apikey|access[-_]?token|client[-_]?id|app[-_]?id|x-algolia-api-key|x-algolia-application-id)$/i;
const CSRF = /csrf|xsrf|forgery|^_token$|^authenticity_token$|requestverificationtoken|^ct0$/i;
const SESSION_COOKIE = /sess|sid|auth|token|login|jwt|user|remember|connect\.sid|_identity/i;

interface Draft extends SecurityScheme {
  operations: Set<string>;
}

function schemeName(base: string, origin: string, multiOrigin: boolean): string {
  if (!multiOrigin) return base;
  return base + "_" + new URL(origin).hostname.replace(/[^a-z0-9]+/gi, "_");
}

function constantSource(
  values: string[],
  name?: string,
  inLocation?: "header" | "query",
): SecurityScheme["source"] | undefined {
  if (new Set(values).size !== 1) return undefined;
  const value = values[0] as string;
  // A placeholder is not a replayable credential: never save "<redacted>" or a sealed handle
  // into the model as a constant; the live page supplies the real value at call time.
  if (!value || isPlaceholderName(value)) return undefined;
  // A session secret or credential-named parameter is never stored as a constant: the caller
  // supplies it or the live page carries it. Storing it would leak and replay a stale token.
  if (name && inLocation === "header" && isSessionSecretHeader(name)) return undefined;
  if (name && inLocation === "query" && SECRET_QUERY_PARAM.test(name)) return undefined;
  return { kind: "constant", value };
}

function dependencySource(operation: Operation, target: string): Dependency["source"] | undefined {
  return operation.dependencies.find((dep) => dep.target === target)?.source;
}

function toSchemeSource(
  source: Dependency["source"] | undefined,
): SecurityScheme["source"] | undefined {
  if (!source) return undefined;
  if (source.kind === "cookie") return { kind: "cookie", name: source.name };
  if (source.kind === "meta") return { kind: "meta", name: source.name };
  if (source.kind === "input")
    return {
      kind: "hidden-input",
      name: source.name,
      selector: `input[type="hidden"][name="${source.name.replace(/["\\]/g, "\\$&")}"]`,
    };
  if (source.kind === "script") return { kind: "inline-script", name: source.name };
  if (source.kind === "response")
    return { kind: "response", operationId: source.operationId, pointer: source.pointer };
  if (source.kind === "storage")
    return {
      kind: "storage",
      storage: source.storage,
      key: source.key,
      ...(source.pointer ? { pointer: source.pointer } : {}),
    };
  return undefined;
}

/** Finds the operation a `response:<url>#<pointer>` tag names, by its URL without the query. */
type Producer = (url: string) => string | undefined;

/**
 * The recorder's provenance tag for a request header, as a scheme source. Call-time discovery
 * (dependencies, the live page) stays the fallback when no recording tagged it.
 */
function provenanceSource(
  members: Member[],
  header: string,
  producer: Producer,
): SecurityScheme["source"] | undefined {
  const tag = members.map((m) => m.exchange.provenance?.[header]).find(Boolean);
  if (!tag) return undefined;
  const [kind, ...rest] = tag.split(":");
  const name = rest.join(":");
  if (!name) return undefined;
  if (kind === "meta") return { kind: "meta", name };
  if (kind === "cookie") return { kind: "cookie", name };
  if (kind === "storage") return { kind: "storage", storage: "localStorage", key: name };
  if (kind !== "response") return undefined;
  const hash = name.lastIndexOf("#");
  const operationId = producer(hash < 0 ? name : name.slice(0, hash));
  if (!operationId || hash < 0) return undefined;
  return { kind: "response", operationId, pointer: name.slice(hash + 1) };
}

function producers(entries: { operation: Operation; members: Member[] }[]): Producer {
  const byUrl = new Map<string, string>();
  for (const { operation, members } of entries)
    for (const { exchange } of members) {
      const url = new URL(exchange.url);
      if (!byUrl.has(url.origin + url.pathname)) byUrl.set(url.origin + url.pathname, operation.id);
    }
  return (raw) => {
    try {
      const url = new URL(raw);
      return byUrl.get(url.origin + url.pathname);
    } catch {
      return undefined;
    }
  };
}

let producer: Producer = () => undefined;

export function inferSecurity(
  entries: { operation: Operation; members: Member[] }[],
): SecurityScheme[] {
  const origins = new Set(entries.map((entry) => entry.operation.origin));
  const multi = origins.size > 1;
  const drafts = new Map<string, Draft>();
  producer = producers(entries);
  const add = (scheme: SecurityScheme, operation: Operation) => {
    const draft = drafts.get(scheme.name) ?? { ...scheme, operations: new Set<string>() };
    draft.operations.add(operation.id);
    if (!draft.origins.includes(operation.origin)) draft.origins.push(operation.origin);
    if (!draft.source && scheme.source) draft.source = scheme.source;
    drafts.set(scheme.name, draft);
    if (!operation.security.includes(scheme.name)) operation.security.push(scheme.name);
  };
  for (const { operation, members } of entries) {
    const name = (base: string) => schemeName(base, operation.origin, multi);
    authorization(operation, members, name, add);
    apiKeys(operation, members, name, add);
    csrf(operation, members, name, add);
    sessionCookie(operation, members, name, add);
  }
  const schemes = [...drafts.values()].map(({ operations, ...scheme }) => {
    void operations;
    return scheme;
  });
  linkRefresh(
    schemes,
    entries.map((entry) => entry.operation),
  );
  return schemes;
}

type Add = (scheme: SecurityScheme, operation: Operation) => void;

function authorization(
  operation: Operation,
  members: Member[],
  name: (base: string) => string,
  add: Add,
): void {
  const values = members
    .map((m) => m.exchange.requestHeaders.authorization)
    .filter((v): v is string => !!v);
  if (!values.length) return;
  const first = values[0] as string;
  if (/^basic\s/i.test(first)) {
    add(
      { name: name("basicAuth"), type: "basic", in: "header", key: "authorization", origins: [] },
      operation,
    );
    return;
  }
  const token = first.replace(/^(bearer|token)\s+/i, "");
  const scheme: SecurityScheme = {
    name: name("bearerAuth"),
    type: "bearer",
    in: "header",
    key: "authorization",
    origins: [],
  };
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) scheme.bearerFormat = "JWT";
  const source =
    toSchemeSource(dependencySource(operation, "header:authorization")) ??
    provenanceSource(members, "authorization", producer) ??
    constantSource(values, "authorization", "header");
  if (source) scheme.source = source;
  add(scheme, operation);
}

function apiKeyValues(
  param: Operation["params"][number],
  members: Member[],
  header: boolean,
): string[] {
  return members
    .map((m) =>
      header
        ? m.exchange.requestHeaders[param.name]
        : new URL(m.exchange.url).searchParams.get(param.name),
    )
    .filter((v): v is string => !!v);
}

function apiKeyScheme(
  operation: Operation,
  param: Operation["params"][number],
  members: Member[],
  name: (base: string) => string,
  header: boolean,
): SecurityScheme {
  const values = apiKeyValues(param, members, header);
  const scheme: SecurityScheme = {
    name: name(param.name.replace(/[^a-z0-9]+/gi, "_")),
    type: "apiKey",
    in: header ? "header" : "query",
    key: param.name,
    origins: [],
  };
  const source =
    toSchemeSource(dependencySource(operation, `${param.in}:${param.name}`)) ??
    (header ? provenanceSource(members, param.name, producer) : undefined) ??
    constantSource(values, param.name, header ? "header" : "query");
  if (source) scheme.source = source;
  return scheme;
}

function apiKeys(
  operation: Operation,
  members: Member[],
  name: (base: string) => string,
  add: Add,
): void {
  for (const param of operation.params) {
    const header =
      param.in === "header" && API_KEY_HEADER.test(param.name) && !CSRF.test(param.name);
    const query = param.in === "query" && API_KEY_QUERY.test(param.name);
    if (!header && !query) continue;
    add(apiKeyScheme(operation, param, members, name, header), operation);
  }
}

/** Where a request carries its CSRF token: a header, a query parameter, or a body field. */
function csrfCarrier(
  member: Member | undefined,
): { header?: string; query?: string; field?: string } | undefined {
  const header = Object.keys(member?.exchange.requestHeaders ?? {}).find(
    (key) => CSRF.test(key) && key !== "cookie",
  );
  if (header) return { header };
  if (!member) return undefined;
  const query = [...new URL(member.exchange.url).searchParams.keys()].find((key) => CSRF.test(key));
  if (query) return { query };
  const value = member.body?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = Object.keys(value).find((key) => CSRF.test(key));
  return field ? { field } : undefined;
}

function csrfTarget(carrier: { header?: string; query?: string; field?: string }): {
  key: string;
  target: string;
  where?: "header" | "query";
} {
  if (carrier.header)
    return { key: carrier.header, target: `header:${carrier.header}`, where: "header" };
  if (carrier.query)
    return { key: carrier.query, target: `query:${carrier.query}`, where: "query" };
  const field = carrier.field as string;
  return { key: field, target: `body:/${field}` };
}

function csrf(
  operation: Operation,
  members: Member[],
  name: (base: string) => string,
  add: Add,
): void {
  const carrier = csrfCarrier(members[0]);
  if (!carrier) return;
  const { key, target, where } = csrfTarget(carrier);
  const scheme: SecurityScheme = { name: name("csrfToken"), type: "csrf", key, origins: [] };
  if (where) scheme.in = where;
  const cookie = cookieNamesOf(members).find((name) => CSRF.test(name));
  const source =
    toSchemeSource(dependencySource(operation, target)) ??
    (where === "header" ? provenanceSource(members, key, producer) : undefined) ??
    (cookie ? ({ kind: "cookie", name: cookie } as const) : undefined);
  if (source) scheme.source = source;
  add(scheme, operation);
}

function sessionCookie(
  operation: Operation,
  members: Member[],
  name: (base: string) => string,
  add: Add,
): void {
  const names = cookieNamesOf(members);
  const session =
    names.find((cookie) => SESSION_COOKIE.test(cookie) && !CSRF.test(cookie)) ?? names[0];
  if (!session) return;
  add(
    { name: name("cookieAuth"), type: "cookie", in: "cookie", key: session, origins: [] },
    operation,
  );
}

/**
 * The cookie names a request sent, from the capture's own cookie list when it has one, else from
 * its cookie header. A sealed handle or a redaction marker is a placeholder, never a name: using
 * one as a scheme key saved an uncallable site API (and the page call then refused its own code).
 */
function cookieNamesOf(members: Member[]): string[] {
  for (const member of members) {
    const listed = (member.exchange.requestCookies ?? []).filter(
      (name) => name && !isPlaceholderName(name),
    );
    if (listed.length) return [...new Set(listed)];
    const header = member.exchange.requestHeaders.cookie;
    if (!header) continue;
    const parsed = header
      .split(/;\s*/)
      .map((pair) => (pair.split("=")[0] ?? "").trim())
      .filter((name) => name !== "" && !isPlaceholderName(name));
    if (parsed.length) return [...new Set(parsed)];
  }
  return [];
}

/** A token that came from an auth operation's response can be renewed by calling it again. */
function linkRefresh(schemes: SecurityScheme[], operations: Operation[]): void {
  for (const scheme of schemes) {
    if (scheme.source?.kind !== "response") continue;
    const producer = operations.find(
      (op) => op.id === (scheme.source as { operationId: string }).operationId,
    );
    // A token endpoint can be called again; a sign-in needs the user's password, so it is not.
    if (
      producer &&
      /refresh|token/i.test(producer.path) &&
      !/log-?in|sign-?in/i.test(producer.path)
    )
      scheme.refresh = { operationId: producer.id, pointer: scheme.source.pointer };
  }
}
