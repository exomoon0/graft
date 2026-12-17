import type { IncomingMessage, ServerResponse } from "node:http";
import { randomToken, sha256Hex, verifyPkceS256 } from "./mcp-oauth-crypto.js";
import type { OAuthClientRecord, OAuthTokenRecord } from "./mcp-oauth-store.js";
import type { OAuthContext } from "./mcp-oauth-support.js";
import {
  authenticateClient,
  parseFormParams,
  parseScope,
  readRawBody,
  sendClientAuthError,
  sendOAuthError,
  sendOAuthJson,
} from "./mcp-oauth-support.js";

// OAuth 2.0 token endpoint (authorization_code + PKCE S256, rotating refresh_token), RFC 7009
// revocation, and explicit grant disconnect. Secrets and codes are never written to logs.

async function parseRequestParams(
  request: IncomingMessage,
): Promise<Record<string, string> | undefined> {
  const raw = await readRawBody(request, 64_000);
  if (raw === undefined) return undefined;
  return parseFormParams(raw, request.headers["content-type"]);
}

function sendEmptyOk(response: ServerResponse, cors: Record<string, string>): void {
  response.writeHead(200, {
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    ...cors,
  });
  response.end();
}

function buildTokens(
  ctx: OAuthContext,
  client: OAuthClientRecord,
  grantId: string,
  scope: string,
  now: number,
): { access: string; refresh: string | undefined; records: OAuthTokenRecord[] } {
  const access = randomToken("graft_oauth_", 32);
  const records: OAuthTokenRecord[] = [
    {
      hash: sha256Hex(access),
      kind: "access",
      grantId,
      clientId: client.clientId,
      clientName: client.clientName,
      scope,
      createdAt: now,
      expiresAt: now + ctx.accessTtlMs,
    },
  ];
  let refresh: string | undefined;
  if (client.grantTypes.includes("refresh_token")) {
    refresh = randomToken("graft_refresh_", 32);
    records.push({
      hash: sha256Hex(refresh),
      kind: "refresh",
      grantId,
      clientId: client.clientId,
      clientName: client.clientName,
      scope,
      createdAt: now,
      expiresAt: now + ctx.refreshTtlMs,
    });
  }
  return { access, refresh, records };
}

function sendTokenResponse(
  ctx: OAuthContext,
  response: ServerResponse,
  access: string,
  refresh: string | undefined,
  scope: string,
  cors: Record<string, string>,
): void {
  sendOAuthJson(
    response,
    200,
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor(ctx.accessTtlMs / 1000)),
      scope,
      ...(refresh ? { refresh_token: refresh } : {}),
    },
    cors,
  );
}

async function handleAuthorizationCode(
  ctx: OAuthContext,
  params: Record<string, string>,
  client: OAuthClientRecord,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const code = params.code ?? "";
  if (!code) {
    sendOAuthError(response, 400, "invalid_request", "code is required", cors);
    return;
  }
  const record = ctx.codes.get(code);
  ctx.codes.delete(code);
  if (!record || record.expiresAt <= ctx.now()) {
    sendOAuthError(
      response,
      400,
      "invalid_grant",
      "Authorization code is invalid, expired or already used",
      cors,
    );
    return;
  }
  const redirectUri = params.redirect_uri ?? "";
  const verifier = params.code_verifier ?? "";
  if (!redirectUri || !verifier) {
    sendOAuthError(
      response,
      400,
      "invalid_request",
      "redirect_uri and code_verifier are required",
      cors,
    );
    return;
  }
  if (record.clientId !== client.clientId || record.redirectUri !== redirectUri) {
    sendOAuthError(
      response,
      400,
      "invalid_grant",
      "Authorization code does not match this request",
      cors,
    );
    return;
  }
  if (!verifyPkceS256(verifier, record.codeChallenge)) {
    sendOAuthError(response, 400, "invalid_grant", "PKCE code_verifier validation failed", cors);
    return;
  }
  const grantId = randomToken("graft_grant_", 16);
  const built = buildTokens(ctx, client, grantId, record.scope, ctx.now());
  await ctx.store.addTokens(built.records);
  ctx.audit(`oauth token issued client=${client.clientId} grant=authorization_code`);
  sendTokenResponse(ctx, response, built.access, built.refresh, record.scope, cors);
}

async function handleRefreshToken(
  ctx: OAuthContext,
  params: Record<string, string>,
  client: OAuthClientRecord,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const refresh = params.refresh_token ?? "";
  if (!refresh) {
    sendOAuthError(response, 400, "invalid_request", "refresh_token is required", cors);
    return;
  }
  if (!client.grantTypes.includes("refresh_token")) {
    sendOAuthError(response, 400, "invalid_grant", "Client is not allowed refresh tokens", cors);
    return;
  }
  const oldHash = sha256Hex(refresh);
  const record = await ctx.store.getToken(oldHash);
  if (!record || record.kind !== "refresh" || record.clientId !== client.clientId) {
    sendOAuthError(response, 400, "invalid_grant", "Refresh token is invalid", cors);
    return;
  }
  const requestedScope = parseScope(params.scope, record.scope);
  if (!requestedScope || requestedScope !== record.scope) {
    sendOAuthError(
      response,
      400,
      "invalid_scope",
      "Requested scope exceeds the original grant",
      cors,
    );
    return;
  }
  if (record.revokedAt || record.expiresAt <= ctx.now()) {
    await ctx.store.rotateRefresh(oldHash, []);
    sendOAuthError(response, 400, "invalid_grant", "Refresh token is expired or revoked", cors);
    return;
  }
  const built = buildTokens(ctx, client, record.grantId, record.scope, ctx.now());
  const rotated = await ctx.store.rotateRefresh(oldHash, built.records);
  if (rotated.status !== "ok") {
    sendOAuthError(response, 400, "invalid_grant", "Refresh token is invalid", cors);
    return;
  }
  ctx.audit(`oauth token refreshed client=${client.clientId} grant=refresh_token`);
  sendTokenResponse(ctx, response, built.access, built.refresh, record.scope, cors);
}

export async function tokenPost(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const params = await parseRequestParams(request);
  if (!params) {
    sendOAuthError(response, 400, "invalid_request", "Malformed request body", cors);
    return;
  }
  const auth = await authenticateClient(ctx, params, request.headers);
  if (!auth.ok) {
    sendClientAuthError(response, auth, cors);
    return;
  }
  const grantType = params.grant_type ?? "";
  if (grantType === "authorization_code") {
    await handleAuthorizationCode(ctx, params, auth.client, response, cors);
    return;
  }
  if (grantType === "refresh_token") {
    await handleRefreshToken(ctx, params, auth.client, response, cors);
    return;
  }
  sendOAuthError(response, 400, "unsupported_grant_type", "Unsupported grant_type", cors);
}

export async function revokePost(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const params = await parseRequestParams(request);
  if (!params) {
    sendOAuthError(response, 400, "invalid_request", "Malformed request body", cors);
    return;
  }
  const auth = await authenticateClient(ctx, params, request.headers);
  if (!auth.ok) {
    sendClientAuthError(response, auth, cors);
    return;
  }
  const token = params.token ?? "";
  if (!token) {
    sendOAuthError(response, 400, "invalid_request", "token is required", cors);
    return;
  }
  const hint = params.token_type_hint;
  if (hint && hint !== "access_token" && hint !== "refresh_token") {
    sendOAuthError(response, 400, "invalid_request", "Unsupported token_type_hint", cors);
    return;
  }
  const hash = sha256Hex(token);
  const record = await ctx.store.getToken(hash);
  if (!record) {
    sendEmptyOk(response, cors);
    return;
  }
  if (record.clientId !== auth.client.clientId) {
    const basic = auth.client.tokenEndpointAuthMethod === "client_secret_basic";
    sendOAuthError(
      response,
      basic ? 401 : 400,
      "invalid_client",
      "Token was not issued to this client",
      basic ? { ...cors, "www-authenticate": 'Basic realm="graft-oauth"' } : cors,
    );
    return;
  }
  await ctx.store.revokeToken(hash);
  ctx.audit(`oauth revoke client=${auth.client.clientId} kind=${record.kind}`);
  sendEmptyOk(response, cors);
}

function bearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  const raw = Array.isArray(header) ? header[0] : header;
  return /^Bearer\s+(\S+)$/i.exec(String(raw ?? "").trim())?.[1];
}

export async function disconnectPost(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  const token = bearerToken(request);
  if (!token) {
    sendOAuthError(response, 401, "invalid_token", "Bearer token required", {
      ...cors,
      "www-authenticate": 'Bearer realm="graft-oauth"',
    });
    return;
  }
  const record = await ctx.store.getToken(sha256Hex(token));
  if (!record || record.revokedAt || record.expiresAt <= ctx.now()) {
    sendOAuthError(response, 401, "invalid_token", "Token is invalid or expired", {
      ...cors,
      "www-authenticate": 'Bearer realm="graft-oauth", error="invalid_token"',
    });
    return;
  }
  await ctx.store.revokeGrant(record.grantId);
  ctx.audit(`oauth disconnect client=${record.clientId}`);
  response.writeHead(204, {
    "cache-control": "no-store",
    pragma: "no-cache",
    ...cors,
  });
  response.end();
}
