import type { IncomingMessage, ServerResponse } from "node:http";
import { derivePublicOrigin, publicResourceUrl } from "./mcp-http-auth.js";
import { randomToken, sha256Hex } from "./mcp-oauth-crypto.js";
import type { OAuthClientAuthMethod, OAuthClientRecord } from "./mcp-oauth-store.js";
import type { OAuthContext } from "./mcp-oauth-support.js";
import {
  OAUTH_SCOPE,
  SUPPORTED_AUTH_METHODS,
  SUPPORTED_GRANT_TYPES,
  parseJsonObject,
  parseScope,
  readRawBody,
  safeClientName,
  sendOAuthError,
  sendOAuthJson,
  validateRedirectUri,
} from "./mcp-oauth-support.js";

// OAuth discovery metadata (RFC 9728 protected resource + RFC 8414 authorization server) and
// dynamic client registration (RFC 7591). Metadata is derived from the trusted public origin.

export function protectedResourceMetadata(base: string): Record<string, unknown> {
  return {
    resource: publicResourceUrl(base),
    authorization_servers: [base],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Graft MCP",
  };
}

export function authorizationServerMetadata(base: string): Record<string, unknown> {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: [
      "none",
      "client_secret_post",
      "client_secret_basic",
    ],
    scopes_supported: [OAUTH_SCOPE],
  };
}

export function sendProtectedResourceMetadata(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): void {
  const base = derivePublicOrigin(ctx.config, request);
  if (!base) {
    sendOAuthError(response, 403, "access_denied", "Host is not allowed", cors);
    return;
  }
  sendOAuthJson(response, 200, protectedResourceMetadata(base), cors);
}

export function sendAuthorizationServerMetadata(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): void {
  const base = derivePublicOrigin(ctx.config, request);
  if (!base) {
    sendOAuthError(response, 403, "access_denied", "Host is not allowed", cors);
    return;
  }
  sendOAuthJson(response, 200, authorizationServerMetadata(base), cors);
}

interface RegistrationInput {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: OAuthClientAuthMethod;
  scope: string;
}

type RegistrationResult =
  { ok: true; value: RegistrationInput } | { ok: false; description: string };

function parseRedirectUris(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) return undefined;
  const uris: string[] = [];
  for (const entry of value) {
    const uri = validateRedirectUri(entry);
    if (!uri) return undefined;
    uris.push(uri);
  }
  return new Set(uris).size === uris.length ? uris : undefined;
}

function parseStringList(value: unknown, fallback: string[]): string[] | undefined {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.some((entry) => typeof entry !== "string")) return undefined;
  return [...new Set(value as string[])];
}

function parseGrantTypes(value: unknown): string[] | undefined {
  const grantTypes = parseStringList(value, ["authorization_code", "refresh_token"]);
  if (!grantTypes || !grantTypes.includes("authorization_code")) return undefined;
  if (grantTypes.some((entry) => !SUPPORTED_GRANT_TYPES.has(entry))) return undefined;
  return grantTypes;
}

function parseResponseTypes(value: unknown): string[] | undefined {
  const responseTypes = parseStringList(value, ["code"]);
  if (!responseTypes || responseTypes.length !== 1 || responseTypes[0] !== "code") return undefined;
  return responseTypes;
}

function parseAuthMethod(value: unknown): OAuthClientAuthMethod | undefined {
  const method = value ?? "none";
  if (typeof method !== "string" || !SUPPORTED_AUTH_METHODS.has(method)) return undefined;
  return method as OAuthClientAuthMethod;
}

function parseRegistrationScope(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== "string") return undefined;
  return parseScope(value as string | undefined, OAUTH_SCOPE);
}

function parseRegistration(body: Record<string, unknown>): RegistrationResult {
  const redirectUris = parseRedirectUris(body.redirect_uris);
  if (!redirectUris)
    return {
      ok: false,
      description:
        "redirect_uris must be 1-10 unique https:// URLs (or http:// loopback / native app schemes), without fragments.",
    };
  const grantTypes = parseGrantTypes(body.grant_types);
  if (!grantTypes)
    return {
      ok: false,
      description: "grant_types must include authorization_code and refresh_token only.",
    };
  const responseTypes = parseResponseTypes(body.response_types);
  if (!responseTypes) return { ok: false, description: 'response_types must be ["code"].' };
  const tokenEndpointAuthMethod = parseAuthMethod(body.token_endpoint_auth_method);
  if (!tokenEndpointAuthMethod)
    return {
      ok: false,
      description:
        "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.",
    };
  const scope = parseRegistrationScope(body.scope);
  if (!scope) return { ok: false, description: `Only scope ${OAUTH_SCOPE} is supported.` };
  return {
    ok: true,
    value: {
      clientName: safeClientName(body.client_name),
      redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod,
      scope,
    },
  };
}

export async function registerClient(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const raw = await readRawBody(request, 64_000);
  const body = raw === undefined ? undefined : parseJsonObject(raw);
  if (!body) {
    sendOAuthError(response, 400, "invalid_client_metadata", "Expected a JSON object body.", cors);
    return;
  }
  const parsed = parseRegistration(body);
  if (!parsed.ok) {
    sendOAuthError(response, 400, "invalid_client_metadata", parsed.description, cors);
    return;
  }
  const input = parsed.value;
  const clientId = randomToken("graft_client_", 18);
  const clientSecret =
    input.tokenEndpointAuthMethod === "none" ? undefined : randomToken("graft_secret_", 32);
  const createdAt = ctx.now();
  const record: OAuthClientRecord = {
    clientId,
    clientName: input.clientName,
    redirectUris: input.redirectUris,
    grantTypes: input.grantTypes,
    responseTypes: input.responseTypes,
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
    scope: input.scope,
    ...(clientSecret ? { secretHash: sha256Hex(clientSecret) } : {}),
    createdAt,
  };
  await ctx.store.addClient(record);
  ctx.audit(`oauth register client=${clientId}`);
  sendOAuthJson(
    response,
    201,
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(createdAt / 1000),
      client_name: input.clientName,
      redirect_uris: input.redirectUris,
      grant_types: input.grantTypes,
      response_types: input.responseTypes,
      token_endpoint_auth_method: input.tokenEndpointAuthMethod,
      scope: input.scope,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    },
    cors,
  );
}
