// Ingress checks for the remote host. Forwarded identity headers are trusted only when the TCP
// peer is an explicitly configured proxy; otherwise they are refused (fail closed). Host and
// Origin are checked against configured public values, mutating viewer requests must carry a
// matching Origin and JSON, and the core socket keeps its own principal separate from viewer
// session tokens. Errors never echo header values or credentials.
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

export interface ProxySecurityConfig {
  trustedProxies: ProxyRule[];
  allowedHosts: string[];
  publicOrigin?: string;
}

interface ProxyRule {
  address: string;
  prefix: number;
  family: 4 | 6;
}

export interface RequestGuardOptions {
  publicOrigin?: string;
  allowedHosts?: readonly string[];
  mutating?: boolean;
  allowCrossSiteNavigation?: boolean;
}

export interface GuardRefusal {
  status: number;
  error: string;
}

const FORWARDED_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
] as const;
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function ipToBigInt(raw: string, family: 4 | 6): bigint {
  if (family === 4) {
    const parts = raw.split(".").map((part) => Number(part));
    return parts.reduce((total, part) => (total << 8n) | BigInt(part), 0n);
  }
  const [head, tail = ""] = raw.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  return groups.reduce((total, group) => (total << 16n) | BigInt(parseInt(group || "0", 16)), 0n);
}

function normalizeAddress(raw: string): { address: string; family: 4 | 6 } | undefined {
  let value =
    raw
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (value.toLowerCase().startsWith("::ffff:")) value = value.slice(7);
  const family = isIP(value);
  if (family === 4 || family === 6) return { address: value, family };
  return undefined;
}

function parseRule(raw: string): ProxyRule | undefined {
  const [addressPart, prefixPart] = raw.split("/");
  const normalized = addressPart ? normalizeAddress(addressPart) : undefined;
  if (!normalized) return undefined;
  const max = normalized.family === 4 ? 32 : 128;
  const prefix = prefixPart === undefined ? max : Number(prefixPart);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) return undefined;
  return { address: normalized.address, prefix, family: normalized.family };
}

function matchesRule(address: string, family: 4 | 6, rule: ProxyRule): boolean {
  if (family !== rule.family) return false;
  const bits = BigInt(rule.family === 4 ? 32 : 128);
  const shift = bits - BigInt(rule.prefix);
  const mask = shift === 0n ? ~0n : ((1n << BigInt(rule.prefix)) - 1n) << shift;
  return (ipToBigInt(address, family) & mask) === (ipToBigInt(rule.address, rule.family) & mask);
}

function parseTrustedProxies(env: NodeJS.ProcessEnv): ProxyRule[] {
  const rules: ProxyRule[] = [];
  for (const raw of splitList(env.GRAFT_TRUSTED_PROXIES)) {
    const rule = parseRule(raw);
    if (!rule) throw new Error("GRAFT_TRUSTED_PROXIES must list IP addresses or CIDR ranges.");
    rules.push(rule);
  }
  return rules;
}

function parsePublicOrigin(raw: string | undefined, allowedHosts: string[]): string | undefined {
  const publicUrl = raw?.trim();
  if (!publicUrl) return undefined;
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    throw new Error("GRAFT_PUBLIC_URL must be an http(s) URL.");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
    throw new Error("GRAFT_PUBLIC_URL must be an http(s) URL without credentials.");
  if (url.search || url.hash)
    throw new Error("GRAFT_PUBLIC_URL must not carry a query or fragment.");
  const host = url.host.toLowerCase();
  if (!allowedHosts.includes(host)) allowedHosts.push(host);
  return url.origin.toLowerCase();
}

/** Parses GRAFT_TRUSTED_PROXIES, GRAFT_ALLOWED_HOSTS and GRAFT_PUBLIC_URL; bad values throw. */
export function parseProxySecurityConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProxySecurityConfig {
  const trustedProxies = parseTrustedProxies(env);
  const allowedHosts = splitList(env.GRAFT_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const publicOrigin = parsePublicOrigin(env.GRAFT_PUBLIC_URL, allowedHosts);
  return {
    trustedProxies,
    allowedHosts,
    ...(publicOrigin ? { publicOrigin } : {}),
  };
}

function peerAddress(request: Pick<IncomingMessage, "socket">): string {
  const raw = request.socket?.remoteAddress ?? "";
  const normalized = normalizeAddress(raw);
  return normalized?.address ?? "";
}

function isTrustedProxy(
  request: Pick<IncomingMessage, "socket">,
  config: ProxySecurityConfig,
): boolean {
  const normalized = normalizeAddress(peerAddress(request));
  if (!normalized) return false;
  return config.trustedProxies.some((rule) =>
    matchesRule(normalized.address, normalized.family, rule),
  );
}

function forwardedHeadersPresent(request: Pick<IncomingMessage, "headers">): boolean {
  return FORWARDED_HEADERS.some((name) => request.headers[name] !== undefined);
}

function headerText(request: Pick<IncomingMessage, "headers">, name: string): string {
  const value = request.headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(",");
  return "";
}

function firstHeaderValue(value: string): string {
  return (value.split(",")[0] ?? "").trim();
}

function hostOf(value: string): string {
  return value.trim().toLowerCase();
}

function originOf(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function crossSiteRefused(
  request: Pick<IncomingMessage, "headers" | "method">,
  options: RequestGuardOptions,
): boolean {
  if (request.headers["sec-fetch-site"] !== "cross-site") return false;
  if (!options.allowCrossSiteNavigation) return true;
  const dest = request.headers["sec-fetch-dest"];
  return !(
    String(request.method ?? "").toUpperCase() === "GET" &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    (dest === undefined || dest === "document")
  );
}

/** Resolves the client identity behind a trusted proxy; undefined means fail closed. */
export function clientAddress(
  request: Pick<IncomingMessage, "socket" | "headers">,
  config: ProxySecurityConfig,
): string | undefined {
  const peer = peerAddress(request);
  if (!forwardedHeadersPresent(request)) return peer || undefined;
  if (!isTrustedProxy(request, config)) return undefined;
  const chain = splitList(headerText(request, "x-forwarded-for"));
  if (!chain.length) return peer || undefined;
  for (let index = chain.length - 1; index >= 0; index--) {
    const item = normalizeAddress(chain[index] ?? "");
    if (!item) return undefined;
    const trusted = config.trustedProxies.some((rule) =>
      matchesRule(item.address, item.family, rule),
    );
    if (!trusted) return item.address;
  }
  return peer || undefined;
}

function effectiveHost(request: Pick<IncomingMessage, "headers">, trusted: boolean): string {
  const rawHost = trusted
    ? firstHeaderValue(headerText(request, "x-forwarded-host")) || headerText(request, "host")
    : headerText(request, "host");
  return hostOf(rawHost);
}

function hostAllowed(
  host: string,
  config: ProxySecurityConfig,
  options: RequestGuardOptions,
): boolean {
  const allowedHosts = [
    ...config.allowedHosts,
    ...(options.allowedHosts ?? []).map((item) => item.toLowerCase()),
  ];
  if (options.publicOrigin) {
    const publicHost = new URL(options.publicOrigin).host.toLowerCase();
    if (!allowedHosts.includes(publicHost)) allowedHosts.push(publicHost);
  }
  return allowedHosts.length > 0 && allowedHosts.includes(host);
}

function schemeFor(forwardedProto: string, request: Pick<IncomingMessage, "socket">): string {
  if (forwardedProto === "https" || forwardedProto === "http") return forwardedProto;
  const encrypted = (request.socket as { encrypted?: boolean } | undefined)?.encrypted;
  return encrypted === true ? "https" : "http";
}

function expectedOrigin(
  request: Pick<IncomingMessage, "headers" | "socket">,
  config: ProxySecurityConfig,
  trusted: boolean,
  host: string,
  options: RequestGuardOptions,
): string | undefined {
  if (options.publicOrigin) return options.publicOrigin.toLowerCase();
  if (config.publicOrigin) return config.publicOrigin;
  const forwardedProto = trusted
    ? firstHeaderValue(headerText(request, "x-forwarded-proto")).toLowerCase()
    : "";
  return originOf(`${schemeFor(forwardedProto, request)}://${host}`);
}

function mutatingRefusal(
  request: Pick<IncomingMessage, "headers" | "socket">,
  config: ProxySecurityConfig,
  trusted: boolean,
  host: string,
  options: RequestGuardOptions,
): GuardRefusal | undefined {
  const origin = request.headers.origin;
  if (typeof origin !== "string" || !origin)
    return { status: 403, error: "Origin required for this request" };
  const expected = expectedOrigin(request, config, trusted, host, options);
  if (!expected || originOf(origin) !== expected)
    return { status: 403, error: "Origin not allowed" };
  const contentType = String(request.headers["content-type"] ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json") return { status: 415, error: "send application/json" };
  return undefined;
}

/** Why a viewer HTTP request is refused, or undefined when it may proceed. */
export function guardRemoteRequest(
  request: Pick<IncomingMessage, "headers" | "method" | "socket">,
  config: ProxySecurityConfig,
  options: RequestGuardOptions = {},
): GuardRefusal | undefined {
  const forwarded = forwardedHeadersPresent(request);
  if (forwarded && !isTrustedProxy(request, config))
    return { status: 403, error: "untrusted proxy headers refused" };
  const host = effectiveHost(request, forwarded);
  if (!host) return { status: 421, error: "missing Host header" };
  if (!hostAllowed(host, config, options)) return { status: 421, error: "wrong host" };
  if (crossSiteRefused(request, options))
    return { status: 403, error: "cross-site request refused" };
  const method = String(request.method ?? "GET").toUpperCase();
  const mutating = options.mutating ?? (method !== "GET" && method !== "HEAD");
  if (mutating) return mutatingRefusal(request, config, forwarded, host, options);
  return undefined;
}

function coreHostRefusal(
  effectiveHost: string,
  config: ProxySecurityConfig,
  forwarded: boolean,
): GuardRefusal | undefined {
  if (!effectiveHost) return { status: 421, error: "missing Host header" };
  const hostname = effectiveHost.replace(/:\d+$/, "");
  const loopback = LOOPBACK_NAMES.has(hostname);
  if (config.allowedHosts.length) {
    if (config.allowedHosts.includes(effectiveHost)) return undefined;
    // The local CLI reads core-connection.json and connects to 127.0.0.1 with a loopback Host.
    // A forwarded request must carry the configured public Host; a direct loopback peer is the
    // same local user the daemon already trusts.
    if (!forwarded && loopback) return undefined;
    return { status: 421, error: "wrong host" };
  }
  if (forwarded) return { status: 421, error: "forwarded core requests need GRAFT_ALLOWED_HOSTS" };
  if (!loopback) return { status: 421, error: "wrong host" };
  return undefined;
}

/** Why a core WebSocket upgrade is refused, or undefined when it may proceed. */
export function coreIngressRefusal(
  request: Pick<IncomingMessage, "headers" | "method" | "socket">,
  env: NodeJS.ProcessEnv = process.env,
): GuardRefusal | undefined {
  if (request.headers.origin) return { status: 403, error: "NATIVE_CLIENT_REQUIRED" };
  let config: ProxySecurityConfig;
  try {
    config = parseProxySecurityConfig(env);
  } catch {
    return { status: 403, error: "invalid proxy configuration" };
  }
  const forwarded = forwardedHeadersPresent(request);
  if (forwarded && !isTrustedProxy(request, config))
    return { status: 403, error: "untrusted proxy headers refused" };
  return coreHostRefusal(effectiveHost(request, forwarded), config, forwarded);
}

/** A viewer-only Authorization header check; never reads query-string tokens. */
export function bearerToken(
  headers: Pick<IncomingMessage["headers"], "authorization">,
): string | undefined {
  const value = headers.authorization;
  if (typeof value !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match?.[1];
}
