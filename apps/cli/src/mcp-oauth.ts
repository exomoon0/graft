import type { IncomingMessage, ServerResponse } from "node:http";
import { derivePublicOrigin, publicBasePath, type HttpMcpConfig } from "./mcp-http-auth.js";
import { sha256Hex } from "./mcp-oauth-crypto.js";
import { authorizeGet, authorizePost } from "./mcp-oauth-authorize.js";
import {
  authorizationServerMetadata,
  protectedResourceMetadata,
  registerClient,
} from "./mcp-oauth-discovery.js";
import { OAuthStore } from "./mcp-oauth-store.js";
import {
  isAuthServerPath,
  isOAuthPath,
  isProtectedResourcePath,
  OAUTH_DEFAULTS,
  OAUTH_SCOPE,
  sendOAuthError,
  sendOAuthJson,
  type OAuthContext,
  type OAuthProviderOptions,
} from "./mcp-oauth-support.js";
import { disconnectPost, revokePost, tokenPost } from "./mcp-oauth-token.js";

export { isOAuthPath };
export type { OAuthProviderOptions };

function methodNotAllowed(
  response: ServerResponse,
  allow: string,
  cors: Record<string, string>,
): void {
  response.setHeader("allow", allow);
  sendOAuthError(response, 405, "invalid_request", "Method not allowed", cors);
}

export class OAuthProvider {
  private readonly ctx: OAuthContext;

  constructor(
    config: HttpMcpConfig,
    audit: (line: string) => void,
    options: OAuthProviderOptions = {},
  ) {
    this.ctx = {
      config,
      store: options.store ?? new OAuthStore(options.tokensDirectory),
      audit,
      now: options.now ?? Date.now,
      codeTtlMs: options.codeTtlMs ?? OAUTH_DEFAULTS.codeTtlMs,
      accessTtlMs: options.accessTtlMs ?? OAUTH_DEFAULTS.accessTtlMs,
      refreshTtlMs: options.refreshTtlMs ?? OAUTH_DEFAULTS.refreshTtlMs,
      consentTtlMs: options.consentTtlMs ?? OAUTH_DEFAULTS.consentTtlMs,
      pending: new Map(),
      codes: new Map(),
    };
  }

  /** Accepts an OAuth access token and returns the MCP client identity it acts as. */
  async verifyAccessToken(token: string): Promise<string | undefined> {
    if (!token.startsWith("graft_oauth_")) return undefined;
    const record = await this.ctx.store.getToken(sha256Hex(token));
    if (!record || record.kind !== "access" || record.revokedAt) return undefined;
    if (record.expiresAt <= this.ctx.now()) return undefined;
    if (!record.scope.split(/\s+/).includes(OAUTH_SCOPE)) return undefined;
    return `oauth:${record.clientId}`;
  }

  /** Handles one OAuth/discovery request. Returns true when the path belongs to OAuth. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    cors: Record<string, string>,
  ): Promise<boolean> {
    const publicPath = publicBasePath(this.ctx.config.publicUrl);
    if (!isOAuthPath(pathname, publicPath)) return false;
    try {
      await this.dispatch(request, response, pathname, cors);
    } catch {
      this.ctx.audit("oauth error");
      if (!response.headersSent) {
        sendOAuthError(response, 500, "server_error", "OAuth request failed", cors);
      } else {
        response.end();
      }
    }
    return true;
  }

  private async dispatch(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    cors: Record<string, string>,
  ): Promise<void> {
    const publicPath = publicBasePath(this.ctx.config.publicUrl);
    if (isProtectedResourcePath(pathname, publicPath))
      return this.discovery(request, response, cors, true);
    if (isAuthServerPath(pathname, publicPath))
      return this.discovery(request, response, cors, false);
    if (pathname === "/oauth/authorize") return this.authorize(request, response, cors);
    if (pathname === "/oauth/register")
      return this.postOnly(request, response, cors, registerClient);
    if (pathname === "/oauth/token") return this.postOnly(request, response, cors, tokenPost);
    if (pathname === "/oauth/revoke") return this.postOnly(request, response, cors, revokePost);
    if (pathname === "/oauth/disconnect")
      return this.postOnly(request, response, cors, disconnectPost);
    sendOAuthError(response, 404, "invalid_request", "Not found", cors);
  }

  private discovery(
    request: IncomingMessage,
    response: ServerResponse,
    cors: Record<string, string>,
    protectedResource: boolean,
  ): void {
    if (request.method !== "GET" && request.method !== "HEAD") {
      methodNotAllowed(response, "GET, HEAD", cors);
      return;
    }
    const base = derivePublicOrigin(this.ctx.config, request);
    if (!base) {
      sendOAuthError(response, 403, "access_denied", "Host is not allowed", cors);
      return;
    }
    const metadata = protectedResource
      ? protectedResourceMetadata(base)
      : authorizationServerMetadata(base);
    sendOAuthJson(response, 200, metadata, cors);
  }

  private authorize(
    request: IncomingMessage,
    response: ServerResponse,
    cors: Record<string, string>,
  ): Promise<void> {
    if (request.method === "GET") return authorizeGet(this.ctx, request, response, cors);
    if (request.method === "POST") return authorizePost(this.ctx, request, response, cors);
    methodNotAllowed(response, "GET, POST", cors);
    return Promise.resolve();
  }

  private postOnly(
    request: IncomingMessage,
    response: ServerResponse,
    cors: Record<string, string>,
    handler: (
      ctx: OAuthContext,
      request: IncomingMessage,
      response: ServerResponse,
      cors: Record<string, string>,
    ) => Promise<void>,
  ): Promise<void> {
    if (request.method !== "POST") {
      methodNotAllowed(response, "POST", cors);
      return Promise.resolve();
    }
    return handler(this.ctx, request, response, cors);
  }
}
