import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { requestToken } from "./mcp-tokens.js";
import {
  cacheKeyFor,
  cacheableResponse,
  etagOf,
  originOf,
  type HttpResponseCache,
} from "./http-cache.js";

// `graft auth-proxy`: a localhost HTTP proxy whose upstream is the user's already-connected
// Chrome (through browser.fetch in the extension), so local scripts and generated SDKs can call
// a site with the user's real cookies and TLS stack — no password, no cookie extraction.
//
// Four security locks, all enforced here and nowhere optional:
//  1. Off by default: the command refuses to start without an explicit, non-empty --allow list
//     (`*` is refused). Only allowlisted hosts are proxied.
//  2. Every request needs a valid Bearer token (the `graft mcp token create` store, or
//     GRAFT_AUTH_PROXY_TOKEN); anything else is 401.
//  3. Read-only by default: GET/HEAD only; POST/PUT/PATCH/DELETE are 403 unless --allow-write.
//  4. Bound to 127.0.0.1 only, no CORS headers are ever sent, and Set-Cookie is stripped from
//     upstream responses so raw session cookies never leave Chrome.
//
// Target addressing: `http://127.0.0.1:<port>/https://host/path?query` (the path is the full
// upstream URL, percent-encoded or plain), the HTTP absolute-form (`GET https://host/path`),
// or an `x-graft-target-url` header. The generated Python SDK uses the percent-encoded path.

export const AUTH_PROXY_HOST = "127.0.0.1";
export const DEFAULT_AUTH_PROXY_PORT = 4792;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const READ_METHODS = new Set(["GET", "HEAD"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** Request headers never forwarded upstream: the proxy's own auth, and what Chrome owns. */
const REQUEST_STRIP = new Set([
  "host",
  "authorization",
  "x-graft-token",
  "x-graft-target-url",
  "cookie",
  "content-length",
  ...HOP_BY_HOP,
]);

export interface ProxyRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ProxyUpstreamResponse {
  status: number;
  statusText?: string;
  headers?: Record<string, string | string[]>;
  text?: string;
  base64?: string;
  json?: unknown;
  truncated?: boolean;
}

export type ProxySender = (request: ProxyRequest) => Promise<ProxyUpstreamResponse>;
export type TokenVerifier = (token: string) => Promise<unknown>;

export interface AuthProxyOptions {
  /** Normalised allowlist entries: exact hosts, or `*.host` for subdomains. */
  allow: string[];
  allowWrite?: boolean;
  port?: number;
  send: ProxySender;
  authorize: (token: string) => Promise<boolean>;
  maxBodyBytes?: number;
  /** Opt-in ordinary HTTP cache for GETs (see http-cache.ts); off when absent. */
  cache?: HttpResponseCache;
}

export interface AuthProxyServer {
  url: string;
  host: typeof AUTH_PROXY_HOST;
  port: number;
  allow: string[];
  allowWrite: boolean;
  close: () => Promise<void>;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Parses the --allow value into normalised entries. Rules: comma-separated hostnames, compared
 * case-insensitively; `example.com` matches only that host, `*.example.com` matches any
 * subdomain of it (one or more labels) but not the apex. Empty lists and `*` are refused, as
 * are schemes, ports, paths and wildcards anywhere else.
 */
export function parseAllowlist(input: string | string[] | undefined): string[] {
  const parts = (Array.isArray(input) ? input : [input ?? ""])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length)
    throw new Error(
      "graft auth-proxy needs an explicit allowlist: --allow <domain[,domain...]> " +
        "(for example --allow example.com,*.api.example.com). It is off without one.",
    );
  const entries: string[] = [];
  for (const part of parts) entries.push(normaliseAllowEntry(part));
  return [...new Set(entries)];
}

function normaliseAllowEntry(part: string): string {
  if (part === "*")
    throw new Error(
      'Refusing --allow *: an allowlist of "*" would proxy every host through your signed-in ' +
        "Chrome. Name the domains instead, e.g. --allow example.com,*.example.com.",
    );
  const wildcard = part.startsWith("*.");
  const host = (wildcard ? part.slice(2) : part).replace(/\.$/, "");
  if (
    host.includes("*") ||
    host.includes("/") ||
    host.includes(":") ||
    host.includes("@") ||
    /\s/.test(host) ||
    !host.split(".").every((label) => HOST_LABEL.test(label))
  )
    throw new Error(
      `Invalid --allow entry "${part}": use a bare hostname (example.com) or a subdomain ` +
        "wildcard (*.example.com) — no scheme, port, path or other wildcard.",
    );
  return wildcard ? `*.${host}` : host;
}

/** Whether `hostname` is allowed: exact match, or `*.suffix` with at least one label before it. */
export function hostAllowed(hostname: string, allow: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  for (const entry of allow) {
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (host === entry) return true;
  }
  return false;
}

/** A token authorizer over the store verifier, plus an optional env token (constant-time). */
export function makeTokenAuthorizer(
  verify: TokenVerifier,
  envToken?: string,
): (token: string) => Promise<boolean> {
  const envHash = envToken ? createHash("sha256").update(envToken).digest() : undefined;
  return async (token) => {
    if (envHash && token) {
      const given = createHash("sha256").update(token).digest();
      if (timingSafeEqual(given, envHash)) return true;
    }
    return (await verify(token)) !== undefined;
  };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const HTTP_URL = /^https?:\/\//i;

function pathCandidate(raw: string): string | undefined {
  if (!raw.startsWith("/")) return undefined;
  const rest = raw.slice(1);
  if (HTTP_URL.test(rest)) return rest;
  const decoded = safeDecode(rest);
  return HTTP_URL.test(decoded) ? decoded : undefined;
}

function targetCandidate(
  rawUrl: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const raw = rawUrl ?? "";
  if (HTTP_URL.test(raw)) return raw;
  const fromPath = pathCandidate(raw);
  if (fromPath) return fromPath;
  const header = headers["x-graft-target-url"];
  return typeof header === "string" && header ? header : undefined;
}

function parseTargetUrl(candidate: string | undefined): URL | undefined {
  if (!candidate) return undefined;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || !url.hostname) return undefined;
  return url;
}

/** The upstream URL a proxy request targets, or undefined when the request names none. */
export function targetUrlOf(
  rawUrl: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): URL | undefined {
  return parseTargetUrl(targetCandidate(rawUrl, headers));
}

/** The browser cell for one proxied request: browser.fetch with cookies, raw bytes back. */
export function proxyCell(request: ProxyRequest): string {
  const init: Record<string, unknown> = {
    method: request.method,
    headers: request.headers,
    credentials: "include",
    as: "base64",
  };
  if (request.body !== undefined) init.body = request.body;
  return `return await browser.fetch(${JSON.stringify(request.url)}, ${JSON.stringify(init)});`;
}

function forwardHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (REQUEST_STRIP.has(lower) || value === undefined) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

async function readBody(request: IncomingMessage, cap: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > cap) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendError(response: ServerResponse, status: number, message: string): void {
  const body = Buffer.from(JSON.stringify({ error: message }));
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(body.length),
  });
  response.end(body);
}

/** Upstream headers safe to send on: no Set-Cookie, no CORS, no hop-by-hop, length recomputed. */
function responseHeaders(
  headers: Record<string, string | string[]> | undefined,
  bodyLength: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || lower.startsWith("access-control-")) continue;
    if (HOP_BY_HOP.has(lower) || lower === "content-length") continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  out["content-length"] = String(bodyLength);
  return out;
}

function upstreamBody(upstream: ProxyUpstreamResponse, headOnly: boolean): Buffer {
  if (headOnly) return Buffer.alloc(0);
  if (upstream.base64 !== undefined) return Buffer.from(upstream.base64, "base64");
  if (upstream.text !== undefined) return Buffer.from(upstream.text, "utf8");
  if (upstream.json !== undefined) return Buffer.from(JSON.stringify(upstream.json), "utf8");
  return Buffer.alloc(0);
}

type HeaderMap = Record<string, string | string[] | undefined>;

async function authorizeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: AuthProxyOptions,
): Promise<boolean> {
  const token = requestToken(request.headers as HeaderMap);
  if (token && (await options.authorize(token))) return true;
  response.setHeader("www-authenticate", "Bearer");
  sendError(response, 401, "a valid Bearer token is required (graft mcp token create)");
  return false;
}

/** True when the method may proceed; answers 403/405 itself when it may not. */
function methodAllowed(
  method: string,
  allowWrite: boolean | undefined,
  response: ServerResponse,
): boolean {
  if (!allowWrite && WRITE_METHODS.has(method)) {
    sendError(
      response,
      403,
      `${method} is a write and this proxy is read-only; restart with --allow-write to allow writes`,
    );
    return false;
  }
  if (!READ_METHODS.has(method) && !WRITE_METHODS.has(method)) {
    sendError(response, 405, `${method} is not supported by graft auth-proxy`);
    return false;
  }
  return true;
}

/** The allowlisted target URL, or undefined after answering 400/403 itself. */
function resolveTarget(
  request: IncomingMessage,
  response: ServerResponse,
  allow: string[],
): URL | undefined {
  const target = targetUrlOf(request.url, request.headers as HeaderMap);
  if (!target) {
    sendError(
      response,
      400,
      "name the target as /<full-url> (e.g. /https://example.com/api), an absolute-form URI, " +
        "or the x-graft-target-url header",
    );
    return undefined;
  }
  if (!hostAllowed(target.hostname, allow)) {
    sendError(response, 403, `${target.hostname} is not on this proxy's --allow list`);
    return undefined;
  }
  return target;
}

async function readRequestBody(
  request: IncomingMessage,
  response: ServerResponse,
  options: AuthProxyOptions,
): Promise<Buffer | undefined> {
  try {
    return await readBody(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    sendError(response, status, error instanceof Error ? error.message : "request body failed");
    return undefined;
  }
}

function respond(
  response: ServerResponse,
  status: number,
  headers: Record<string, string | string[]> | undefined,
  payload: Buffer,
  cacheState?: string,
): void {
  const safe = responseHeaders(headers, payload.length);
  if (cacheState) safe["x-graft-cache"] = cacheState;
  response.writeHead(status, safe);
  response.end(payload);
}

/** A cache that throws (disk full, corrupt file) must never break the proxy: reads miss. */
async function cacheGet(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

type CacheEntry = Awaited<ReturnType<HttpResponseCache["getStale"]>>;

/** Answers from a fresh cache entry; returns true when it did (the caller is done). */
async function respondFresh(
  cache: HttpResponseCache,
  key: string,
  response: ServerResponse,
): Promise<boolean> {
  const fresh = (await cacheGet(() => cache.getFresh(key))) as CacheEntry;
  if (!fresh) return false;
  respond(response, fresh.status, fresh.headers, Buffer.from(fresh.bodyBase64, "base64"), "hit");
  return true;
}

/** The stale entry for a conditional request, with If-None-Match armed on the forwarded headers. */
async function staleFor(
  cache: HttpResponseCache,
  key: string,
  forwarded: Record<string, string>,
): Promise<CacheEntry> {
  const stale = (await cacheGet(() => cache.getStale(key))) as CacheEntry;
  if (stale?.etag && !forwarded["if-none-match"]) forwarded["if-none-match"] = stale.etag;
  return stale;
}

/** A stale entry revalidated by a 304: serve the cached body afresh. True when it answered. */
async function respondRevalidated(
  cache: HttpResponseCache,
  key: string,
  stale: CacheEntry,
  upstream: ProxyUpstreamResponse,
  response: ServerResponse,
): Promise<boolean> {
  if (!stale || upstream.status !== 304) return false;
  await cacheGet(() => cache.refresh(key, upstream.headers));
  respond(
    response,
    stale.status,
    stale.headers,
    Buffer.from(stale.bodyBase64, "base64"),
    "revalidated",
  );
  return true;
}

async function storeInCache(
  cache: HttpResponseCache,
  key: string,
  target: URL,
  upstream: ProxyUpstreamResponse,
  payload: Buffer,
): Promise<void> {
  if (!cacheableResponse(upstream.status, upstream.headers)) return;
  const etag = etagOf(upstream.headers);
  await cacheGet(() =>
    cache.set({
      key,
      url: target.href,
      host: target.hostname,
      status: upstream.status,
      headers: upstream.headers ?? {},
      bodyBase64: payload.toString("base64"),
      ...(etag ? { etag } : {}),
    }),
  );
}

/** A successful write invalidates the target origin's cached reads (conservative, ordinary). */
async function invalidateAfterWrite(
  cache: HttpResponseCache | undefined,
  method: string,
  target: URL,
  status: number,
): Promise<void> {
  if (!cache || READ_METHODS.has(method) || status < 200 || status >= 400) return;
  await cacheGet(() => cache.invalidateOrigin(originOf(target.href)));
}

/** Sends one request upstream; answers 502 itself (and returns undefined) on any failure. */
async function sendUpstream(
  options: AuthProxyOptions,
  method: string,
  target: URL,
  forwarded: Record<string, string>,
  body: Buffer,
  response: ServerResponse,
): Promise<ProxyUpstreamResponse | undefined> {
  let upstream: ProxyUpstreamResponse;
  try {
    upstream = await options.send({
      method,
      url: target.href,
      headers: forwarded,
      ...(body.length && !READ_METHODS.has(method) ? { body: body.toString("utf8") } : {}),
    });
  } catch (error) {
    sendError(response, 502, error instanceof Error ? error.message : "upstream request failed");
    return undefined;
  }
  if (!upstream || typeof upstream.status !== "number") {
    sendError(response, 502, "the browser returned no response");
    return undefined;
  }
  return upstream;
}

async function sendAndRespond(
  request: IncomingMessage,
  response: ServerResponse,
  options: AuthProxyOptions,
  method: string,
  target: URL,
  body: Buffer,
): Promise<void> {
  const cache = method === "GET" ? options.cache : undefined;
  const key = cacheKeyFor(method, target.href);
  const forwarded = forwardHeaders(request.headers as HeaderMap);
  let stale: CacheEntry;
  if (cache) {
    if (await respondFresh(cache, key, response)) return;
    stale = await staleFor(cache, key, forwarded);
  }
  const upstream = await sendUpstream(options, method, target, forwarded, body, response);
  if (!upstream) return;
  if (cache && stale && (await respondRevalidated(cache, key, stale, upstream, response))) return;
  const payload = upstreamBody(upstream, method === "HEAD");
  if (cache) await storeInCache(cache, key, target, upstream, payload);
  await invalidateAfterWrite(options.cache, method, target, upstream.status);
  respond(response, upstream.status, upstream.headers, payload, cache ? "miss" : undefined);
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: AuthProxyOptions,
): Promise<void> {
  if (!(await authorizeRequest(request, response, options))) return;
  const method = (request.method ?? "GET").toUpperCase();
  if (!methodAllowed(method, options.allowWrite, response)) return;
  const target = resolveTarget(request, response, options.allow);
  if (!target) return;
  const body = await readRequestBody(request, response, options);
  if (body === undefined) return;
  await sendAndRespond(request, response, options, method, target, body);
}

/** Starts the proxy on 127.0.0.1 only. The allowlist is required and must already be parsed. */
export async function startAuthProxy(options: AuthProxyOptions): Promise<AuthProxyServer> {
  if (!options.allow.length) throw new Error("graft auth-proxy needs a non-empty --allow list");
  const server = createServer((request, response) => {
    handleRequest(request, response, options).catch((error: unknown) => {
      if (!response.headersSent)
        sendError(response, 500, error instanceof Error ? error.message : "proxy error");
      else response.end();
    });
  });
  const port = options.port ?? DEFAULT_AUTH_PROXY_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, AUTH_PROXY_HOST, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("auth-proxy did not bind a port");
  return {
    url: `http://${AUTH_PROXY_HOST}:${address.port}`,
    host: AUTH_PROXY_HOST,
    port: address.port,
    allow: [...options.allow],
    allowWrite: options.allowWrite ?? false,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}
