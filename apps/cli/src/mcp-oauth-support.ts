import type { IncomingMessage, ServerResponse } from "node:http";
import { isLoopbackHost, type HttpMcpConfig } from "./mcp-http-auth.js";
import { constantTimeEqual, sha256Hex } from "./mcp-oauth-crypto.js";
import { htmlHeaders } from "./mcp-oauth-pages.js";
import type { OAuthClientRecord, OAuthStore } from "./mcp-oauth-store.js";

// Shared OAuth constants, request parsing, client authentication and response helpers for the MCP
// OAuth 2.0 + PKCE endpoints. Every endpoint is fail-closed: strict parsing, no secret echoing.

export const OAUTH_SCOPE = "mcp";
export const SUPPORTED_SCOPES = new Set([OAUTH_SCOPE]);
export const SUPPORTED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);
export const SUPPORTED_AUTH_METHODS = new Set([
  "none",
  "client_secret_post",
  "client_secret_basic",
]);

const PROTECTED_RESOURCE_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);
const AUTH_SERVER_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/mcp",
]);
const OAUTH_ENDPOINT_PATHS = new Set([
  "/oauth/register",
  "/oauth/authorize",
  "/oauth/token",
  "/oauth/revoke",
  "/oauth/disconnect",
]);

export function isProtectedResourcePath(pathname: string, publicPath = ""): boolean {
  if (PROTECTED_RESOURCE_PATHS.has(pathname)) return true;
  return Boolean(publicPath) && pathname === `/.well-known/oauth-protected-resource${publicPath}`;
}

export function isAuthServerPath(pathname: string, publicPath = ""): boolean {
  if (AUTH_SERVER_PATHS.has(pathname)) return true;
  return Boolean(publicPath) && pathname === `/.well-known/oauth-authorization-server${publicPath}`;
}

export function isOAuthPath(pathname: string, publicPath = ""): boolean {
  return (
    isProtectedResourcePath(pathname, publicPath) ||
    isAuthServerPath(pathname, publicPath) ||
    OAUTH_ENDPOINT_PATHS.has(pathname)
  );
}

export interface PendingConsent {
  id: string;
  csrf: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string | undefined;
  codeChallenge: string;
  scope: string;
  resource: string;
  expiresAt: number;
}

export interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  expiresAt: number;
}

export interface OAuthContext {
  config: HttpMcpConfig;
  store: OAuthStore;
  audit: (line: string) => void;
  now: () => number;
  codeTtlMs: number;
  accessTtlMs: number;
  refreshTtlMs: number;
  consentTtlMs: number;
  pending: Map<string, PendingConsent>;
  codes: Map<string, AuthCodeRecord>;
}

export interface OAuthProviderOptions {
  now?: (() => number) | undefined;
  codeTtlMs?: number | undefined;
  accessTtlMs?: number | undefined;
  refreshTtlMs?: number | undefined;
  consentTtlMs?: number | undefined;
  tokensDirectory?: string | undefined;
  store?: OAuthStore | undefined;
}

export const OAUTH_DEFAULTS = {
  codeTtlMs: 120_000,
  accessTtlMs: 3_600_000,
  refreshTtlMs: 30 * 24 * 3_600_000,
  consentTtlMs: 10 * 60_000,
};

export function sendOAuthJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(body === undefined ? "" : JSON.stringify(body));
}

export function sendOAuthError(
  response: ServerResponse,
  status: number,
  error: string,
  description: string,
  headers: Record<string, string> = {},
): void {
  sendOAuthJson(
    response,
    status,
    { error, ...(description ? { error_description: description } : {}) },
    headers,
  );
}

export function sendHtml(
  response: ServerResponse,
  status: number,
  html: string,
  cors: Record<string, string> = {},
  formAction?: string,
): void {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    ...htmlHeaders(cors, formAction),
  });
  response.end(html);
}

export function sendRedirect(
  response: ServerResponse,
  location: string,
  cors: Record<string, string> = {},
): void {
  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    pragma: "no-cache",
    ...cors,
  });
  response.end();
}

export async function readRawBody(
  request: IncomingMessage,
  limit = 100_000,
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Parses urlencoded form bodies (and JSON objects with string/number fields for convenience). */
export function parseFormParams(
  raw: string,
  contentType: string | undefined,
): Record<string, string> | undefined {
  if (
    String(contentType ?? "")
      .toLowerCase()
      .includes("application/json")
  ) {
    const parsed = parseJsonObject(raw);
    if (!parsed) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
      else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
    }
    return out;
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [key, value] of params) out[key] = value;
  return out;
}

function hasControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : char;
  }
  return out;
}

const DANGEROUS_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "blob"]);

function safeRedirectUrl(url: URL): boolean {
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (DANGEROUS_SCHEMES.has(scheme)) return false;
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "http:") return isLoopbackHost(url.hostname);
  if (url.protocol === "https:") return true;
  return /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

export function validateRedirectUri(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /\s/.test(raw) || hasControlChars(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return safeRedirectUrl(url) ? raw : undefined;
}

export function parseScope(requested: string | undefined, fallback: string): string | undefined {
  const value = String(requested ?? "").trim();
  if (!value) return fallback;
  const parts = value.split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  for (const scope of parts) if (!SUPPORTED_SCOPES.has(scope)) return undefined;
  return [...new Set(parts)].join(" ");
}

export function safeClientName(value: unknown): string {
  if (typeof value !== "string") return "MCP client";
  const cleaned = stripControlChars(value).trim().slice(0, 100);
  return cleaned || "MCP client";
}

function decodeBasicPart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function basicCredentials(
  header: string | string[] | undefined,
): { id: string; secret: string } | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  const match = /^Basic\s+(\S+)$/i.exec(String(raw ?? "").trim());
  if (!match?.[1]) return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const index = decoded.indexOf(":");
  if (index < 0) return undefined;
  return {
    id: decodeBasicPart(decoded.slice(0, index)),
    secret: decodeBasicPart(decoded.slice(index + 1)),
  };
}

export type ClientAuthResult =
  | { ok: true; client: OAuthClientRecord }
  | { ok: false; reason: "missing" | "invalid"; basic: boolean };

function verifyClientSecret(client: OAuthClientRecord, secret: string): boolean {
  if (!client.secretHash) return false;
  return constantTimeEqual(sha256Hex(secret), client.secretHash);
}

function clientSecretAccepted(
  client: OAuthClientRecord,
  basic: { id: string; secret: string } | undefined,
  bodySecret: string,
): boolean {
  const method = client.tokenEndpointAuthMethod;
  if (method === "none") return !bodySecret && !basic?.secret;
  if (method === "client_secret_basic")
    return Boolean(basic?.secret) && verifyClientSecret(client, basic?.secret ?? "");
  return Boolean(bodySecret) && verifyClientSecret(client, bodySecret);
}

interface ClientCredentials {
  basic: { id: string; secret: string } | undefined;
  usesBasic: boolean;
  bodyId: string;
  bodySecret: string;
}

function credentialsOf(
  params: Record<string, string>,
  headers: IncomingMessage["headers"],
): ClientCredentials {
  const authorization = headers.authorization;
  return {
    basic: basicCredentials(authorization),
    usesBasic: /^Basic\s+/i.test(String(authorization ?? "").trim()),
    bodyId: (params.client_id ?? "").trim(),
    bodySecret: params.client_secret ?? "",
  };
}

function credentialConflict(creds: ClientCredentials): boolean {
  return Boolean(creds.basic && creds.bodyId && creds.bodyId !== creds.basic.id);
}

export async function authenticateClient(
  ctx: OAuthContext,
  params: Record<string, string>,
  headers: IncomingMessage["headers"],
): Promise<ClientAuthResult> {
  const creds = credentialsOf(params, headers);
  if (creds.usesBasic && !creds.basic) return { ok: false, reason: "invalid", basic: true };
  const clientId = creds.basic?.id || creds.bodyId;
  if (!clientId) return { ok: false, reason: "missing", basic: creds.usesBasic };
  if (credentialConflict(creds)) return { ok: false, reason: "invalid", basic: true };
  const client = await ctx.store.getClient(clientId);
  if (!client) return { ok: false, reason: "invalid", basic: creds.usesBasic };
  if (!clientSecretAccepted(client, creds.basic, creds.bodySecret))
    return {
      ok: false,
      reason: "invalid",
      basic: creds.usesBasic || client.tokenEndpointAuthMethod === "client_secret_basic",
    };
  return { ok: true, client };
}

export function sendClientAuthError(
  response: ServerResponse,
  result: Extract<ClientAuthResult, { ok: false }>,
  cors: Record<string, string>,
): void {
  if (result.reason === "missing") {
    sendOAuthError(response, 400, "invalid_request", "client_id is required", cors);
    return;
  }
  const headers: Record<string, string> = result.basic
    ? { ...cors, "www-authenticate": 'Basic realm="graft-oauth"' }
    : cors;
  sendOAuthError(
    response,
    result.basic ? 401 : 400,
    "invalid_client",
    "Client authentication failed",
    headers,
  );
}
