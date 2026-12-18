import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { readTokens, requestToken, verifyToken } from "./mcp-tokens.js";

// Auth, Host and Origin rules for `graft mcp --http` (Streamable HTTP). A request needs a bearer
// token: the shared secret in GRAFT_MCP_HTTP_TOKEN, or a per-client token from
// `graft mcp token create` (only its hash is stored). With no token configured at all the server
// may still run, but only on loopback and only for loopback Hosts: unauthenticated is never
// tunnel-shaped. A non-loopback bind (or a non-loopback allowed Host, which is how a tunnel
// hostname is admitted) without a token is refused at startup.

export type HttpAuthMode = "token" | "loopback-anon";

export interface HttpMcpConfig {
  port: number;
  bindHost: string;
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
  envToken?: string;
  publicUrl?: string;
  requireAuth: boolean;
  authMode: HttpAuthMode;
}

export interface HttpMcpConfigInput {
  port?: number | undefined;
  host?: string | undefined;
  allowedHosts?: string[] | undefined;
  allowedOrigins?: string[] | undefined;
  /** Test seam: where client tokens live (default: Graft's data directory). */
  tokensDirectory?: string | undefined;
  /** Public origin advertised in OAuth metadata (overrides Host-derived origin). */
  publicUrl?: string | undefined;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.trim().toLowerCase());
}

/** The hostname part of a Host header or bare host value (`[::1]:4790` keeps its brackets off). */
export function hostnameOf(host: string | undefined): string {
  const value = String(host ?? "")
    .trim()
    .toLowerCase();
  if (value.startsWith("[")) return value.slice(1, value.indexOf("]"));
  return value.split(":")[0] ?? "";
}

function splitList(values: readonly string[] | undefined, env: string | undefined): string[] {
  const out = [...(values ?? [])];
  for (const part of String(env ?? "").split(",")) if (part.trim()) out.push(part.trim());
  return out;
}

function normalizedHosts(
  values: readonly string[] | undefined,
  env: string | undefined,
): Set<string> {
  const hosts = new Set<string>();
  for (const value of splitList(values, env)) {
    const host = hostnameOf(value);
    if (host) hosts.add(host);
  }
  return hosts;
}

function portOf(input: HttpMcpConfigInput): number {
  const port = input.port ?? 4790;
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid MCP HTTP port: ${String(input.port)}`);
  return port;
}

function bindHostOf(input: HttpMcpConfigInput, env: NodeJS.ProcessEnv): string {
  const bindHost = (input.host ?? env.GRAFT_MCP_HOST ?? "127.0.0.1").trim();
  return bindHost || "127.0.0.1";
}

function allowedOriginsOf(
  values: readonly string[] | undefined,
  env: string | undefined,
): Set<string> {
  return new Set(splitList(values, env).map((origin) => origin.replace(/\/$/, "")));
}

/** Validates `--public-url` / GRAFT_MCP_PUBLIC_URL as an http(s) base with an optional subpath. */
export function normalizePublicUrl(raw: string | undefined): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      `Invalid public URL: ${value}. Use a URL like https://mcp.example.com or https://mcp.example.com/graft-mcp`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Invalid public URL: only http:// and https:// are supported.");
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      `Invalid public URL: ${value}. Use only an http(s) URL with an optional path (no query, fragment or credentials).`,
    );
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

/** The subpath a public URL is mounted under ("" for a bare origin). */
export function publicBasePath(publicUrl: string | undefined): string {
  if (!publicUrl) return "";
  try {
    const path = new URL(publicUrl).pathname.replace(/\/+$/, "");
    return path === "/" ? "" : path;
  } catch {
    return "";
  }
}

/**
 * The MCP resource identifier advertised for a public base. A bare origin serves MCP at /mcp; a
 * public URL that names a subpath (a reverse proxy mount like https://host/graft-mcp) is the
 * endpoint itself, so its resource is that URL, not `${base}/mcp`.
 */
export function publicResourceUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return publicBasePath(trimmed) ? trimmed : `${trimmed}/mcp`;
}

/** RFC 9728 path-inserted protected-resource metadata URL for a public base. */
export function protectedResourceMetadataUrl(base: string): string {
  try {
    return `${new URL(base).origin}/.well-known/oauth-protected-resource${publicBasePath(base)}`;
  } catch {
    return `${base}/.well-known/oauth-protected-resource`;
  }
}

/**
 * Resolves bind, token and allowlists. Throws when the requested shape would expose the server
 * without a token: binding off loopback, or admitting a non-loopback Host (a tunnel hostname).
 */
export async function resolveHttpMcpConfig(
  input: HttpMcpConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<HttpMcpConfig> {
  const envToken = env.GRAFT_MCP_HTTP_TOKEN?.trim() || undefined;
  const storedCount = (await readTokens(input.tokensDirectory)).length;
  const requireAuth = envToken !== undefined || storedCount > 0;
  const publicUrl = normalizePublicUrl(input.publicUrl ?? env.GRAFT_MCP_PUBLIC_URL);
  const allowedHosts = normalizedHosts(input.allowedHosts, env.GRAFT_MCP_ALLOWED_HOSTS);
  if (publicUrl) {
    const publicHost = hostnameOf(new URL(publicUrl).host);
    if (publicHost) allowedHosts.add(publicHost);
  }
  const config: HttpMcpConfig = {
    port: portOf(input),
    bindHost: bindHostOf(input, env),
    allowedHosts,
    allowedOrigins: allowedOriginsOf(input.allowedOrigins, env.GRAFT_MCP_ALLOWED_ORIGINS),
    ...(envToken ? { envToken } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    requireAuth,
    authMode: requireAuth ? "token" : "loopback-anon",
  };
  assertBindAllowed(config);
  return config;
}

function assertBindAllowed(config: HttpMcpConfig): void {
  if (config.requireAuth) return;
  const tokenHint =
    "set GRAFT_MCP_HTTP_TOKEN=<secret> or run `graft mcp token create --name <client>` first";
  if (!isLoopbackHost(config.bindHost) && config.bindHost !== "0.0.0.0" && config.bindHost !== "::")
    throw new Error(
      `Refusing to bind the MCP HTTP server to ${config.bindHost} without a token: ${tokenHint}.`,
    );
  if (config.bindHost === "0.0.0.0" || config.bindHost === "::")
    throw new Error(
      `Refusing to bind the MCP HTTP server to all interfaces without a token: ${tokenHint}.`,
    );
  const tunnelHost = [...config.allowedHosts].find((host) => !isLoopbackHost(host));
  if (tunnelHost)
    throw new Error(
      `Refusing the non-loopback Host ${tunnelHost} without a token: a tunnel would expose an ` +
        `unauthenticated server. ${tokenHint}, and never expose Graft without a token.`,
    );
}

/** Constant-time compare via fixed-length hashes, so neither length nor prefix leaks. */
export function tokenMatches(given: string, expected: string): boolean {
  const left = Buffer.from(createHash("sha256").update(given).digest("hex"), "hex");
  const right = Buffer.from(createHash("sha256").update(expected).digest("hex"), "hex");
  return timingSafeEqual(left, right);
}

export type TokenVerifier = (token: string) => Promise<string | undefined>;

/**
 * The client identity a request may act as, or undefined when its token is missing or wrong.
 * In loopback-anon mode (no token configured anywhere) the identity is fixed and tokenless
 * loopback requests pass; Host/origin checks elsewhere keep that mode off non-loopback shapes.
 */
export async function authenticate(
  config: HttpMcpConfig,
  headers: IncomingMessage["headers"],
  verify?: TokenVerifier,
  tokensDirectory?: string,
  oauthVerify?: TokenVerifier,
): Promise<string | undefined> {
  const token = requestToken(headers);
  if (verify) return token ? verify(token) : undefined;
  if (!config.requireAuth) return "loopback-anon";
  if (!token) return undefined;
  if (config.envToken && tokenMatches(token, config.envToken)) return "env-token";
  const stored = await verifyToken(token, tokensDirectory);
  if (stored) return stored;
  return oauthVerify ? oauthVerify(token) : undefined;
}

/** DNS-rebinding guard: a loopback Host, a configured tunnel Host, or the bind host itself. */
export function hostAllowed(config: HttpMcpConfig, headers: IncomingMessage["headers"]): boolean {
  const host = hostnameOf(headers.host);
  if (!host) return false;
  if (isLoopbackHost(host) || config.allowedHosts.has(host)) return true;
  const bind = hostnameOf(config.bindHost);
  return bind === host && bind !== "0.0.0.0" && bind !== "";
}

/**
 * Browser-origin guard (the spec's Origin validation): no Origin (a server-side connector or a
 * tunnel fetch) passes, as do loopback origins, same-origin pages, browser extensions and any
 * explicitly configured origin. Everything else is a cross-origin browser page: refuse it.
 */
export function originAllowed(config: HttpMcpConfig, headers: IncomingMessage["headers"]): boolean {
  return originAllowedAt(config, headers);
}

/** Origin check that also admits the request's trusted public origin (proxy-forwarded Host). */
export function originAllowedAt(
  config: HttpMcpConfig,
  headers: IncomingMessage["headers"],
  publicOrigin?: string,
): boolean {
  const origin = headers.origin;
  if (!origin) return true;
  const normalized = origin.replace(/\/$/, "");
  if (config.allowedOrigins.has(normalized)) return true;
  if (publicOrigin && (normalized === publicOrigin || normalized === originOf(publicOrigin)))
    return true;
  if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return isLoopbackHost(url.hostname) || url.host === String(headers.host ?? "");
}

function originOf(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function headerFirst(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = String(raw ?? "")
    .split(",")[0]
    ?.trim();
  return first || undefined;
}

function isLoopbackPeer(address: string | undefined): boolean {
  const value = String(address ?? "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

/**
 * The public origin (scheme + host) OAuth metadata and 401 challenges advertise. Explicit
 * `--public-url` wins. Otherwise the Host header must already be allowed (loopback, bind host or
 * allowed/tunnel host), and proxy headers are honored only from a loopback peer. Non-loopback
 * origins are always https (fail-closed, never downgraded by a header).
 */
export function derivePublicOrigin(
  config: HttpMcpConfig,
  request: Pick<IncomingMessage, "headers" | "socket">,
): string | undefined {
  if (config.publicUrl) return config.publicUrl;
  if (!hostAllowed(config, request.headers)) return undefined;
  const trustedProxy = isLoopbackPeer(request.socket?.remoteAddress);
  const forwardedHost = trustedProxy ? headerFirst(request.headers["x-forwarded-host"]) : undefined;
  const host =
    forwardedHost && hostAllowed(config, { host: forwardedHost })
      ? forwardedHost
      : headerFirst(request.headers.host);
  if (!host) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return undefined;
  }
  if (isLoopbackHost(url.hostname)) return `http://${url.host}`;
  return `https://${url.host}`;
}

/** CORS answers for a browser client whose Origin passed `originAllowed`; empty otherwise. */
export function corsHeaders(
  config: HttpMcpConfig,
  headers: IncomingMessage["headers"],
  publicOrigin?: string,
): Record<string, string> {
  const origin = headers.origin;
  if (!origin || !originAllowedAt(config, headers, publicOrigin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers":
      "authorization, content-type, mcp-session-id, mcp-protocol-version, x-graft-token",
    "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}
