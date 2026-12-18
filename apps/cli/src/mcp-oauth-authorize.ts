import type { IncomingMessage, ServerResponse } from "node:http";
import { derivePublicOrigin, publicResourceUrl } from "./mcp-http-auth.js";
import { constantTimeEqual, isValidPkceChallenge, randomToken } from "./mcp-oauth-crypto.js";
import { consentFormAction, renderConsentPage, renderErrorPage } from "./mcp-oauth-pages.js";
import type { OAuthContext, PendingConsent } from "./mcp-oauth-support.js";
import {
  OAUTH_SCOPE,
  parseFormParams,
  parseScope,
  readRawBody,
  sendHtml,
  sendRedirect,
} from "./mcp-oauth-support.js";

// Local consent screen for OAuth 2.0 authorization code + PKCE. GET validates the client, exact
// redirect_uri and PKCE S256 challenge, then renders a CSRF-protected consent form. POST approves
// (issues a single-use short-TTL code) or denies (redirects with access_denied, preserving state).

function pruneExpired(ctx: OAuthContext): void {
  const now = ctx.now();
  for (const [id, pending] of ctx.pending) if (pending.expiresAt <= now) ctx.pending.delete(id);
  for (const [code, record] of ctx.codes) if (record.expiresAt <= now) ctx.codes.delete(code);
}

function redirectError(
  response: ServerResponse,
  redirectUri: string,
  state: string | null,
  error: string,
  description: string,
  cors: Record<string, string>,
): void {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    sendHtml(
      response,
      400,
      renderErrorPage("Invalid redirect", "redirect_uri is not a URL."),
      cors,
    );
    return;
  }
  url.searchParams.set("error", error);
  if (description) url.searchParams.set("error_description", description);
  if (state !== null) url.searchParams.set("state", state);
  sendRedirect(response, url.toString(), cors);
}

function authorizeQuery(request: IncomingMessage): URLSearchParams {
  return new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
}

interface CheckedAuthorize {
  redirectUri: string;
  state: string | null;
  scope: string;
  codeChallenge: string;
  resource: string;
}

type AuthorizeCheck =
  { ok: true; value: CheckedAuthorize } | { ok: false; error: string; description: string };

type AuthorizeFailure = { ok: false; error: string; description: string };

function checkPkce(query: URLSearchParams): { ok: true; challenge: string } | AuthorizeFailure {
  const challenge = query.get("code_challenge") ?? "";
  const method = query.get("code_challenge_method") ?? "";
  if (method !== "S256" || !isValidPkceChallenge(challenge))
    return {
      ok: false,
      error: "invalid_request",
      description: "PKCE with code_challenge_method=S256 is required.",
    };
  return { ok: true, challenge };
}

function checkAuthorizeParams(
  base: string,
  query: URLSearchParams,
  fallbackScope: string,
): AuthorizeCheck {
  if (query.get("response_type") !== "code")
    return {
      ok: false,
      error: "unsupported_response_type",
      description: "Only response_type=code is supported.",
    };
  const scope = parseScope(query.get("scope") ?? undefined, fallbackScope || OAUTH_SCOPE);
  if (!scope) return { ok: false, error: "invalid_scope", description: "Unsupported scope." };
  const pkce = checkPkce(query);
  if (!pkce.ok) return pkce;
  const expectedResource = publicResourceUrl(base);
  const resource = query.get("resource") ?? expectedResource;
  if (resource !== expectedResource && resource !== base && resource !== `${base}/mcp`)
    return {
      ok: false,
      error: "invalid_target",
      description: `resource must be ${expectedResource}.`,
    };
  return {
    ok: true,
    value: {
      redirectUri: query.get("redirect_uri") ?? "",
      state: query.get("state"),
      scope,
      codeChallenge: pkce.challenge,
      resource: expectedResource,
    },
  };
}

export async function authorizeGet(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  pruneExpired(ctx);
  const base = derivePublicOrigin(ctx.config, request);
  if (!base) {
    sendHtml(response, 403, renderErrorPage("Forbidden", "Host is not allowed."), cors);
    return;
  }
  const query = authorizeQuery(request);
  const clientId = (query.get("client_id") ?? "").trim();
  const redirectUri = query.get("redirect_uri") ?? "";
  const client = clientId ? await ctx.store.getClient(clientId) : undefined;
  if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
    sendHtml(
      response,
      400,
      renderErrorPage(
        "Invalid authorization request",
        "Unknown client_id or redirect_uri is not registered for this client.",
      ),
      cors,
    );
    return;
  }
  const checked = checkAuthorizeParams(base, query, client.scope);
  if (!checked.ok) {
    redirectError(
      response,
      redirectUri,
      query.get("state"),
      checked.error,
      checked.description,
      cors,
    );
    return;
  }
  const pending: PendingConsent = {
    id: randomToken("req_", 18),
    csrf: randomToken("csrf_", 24),
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUri,
    ...(checked.value.state !== null ? { state: checked.value.state } : {}),
    codeChallenge: checked.value.codeChallenge,
    scope: checked.value.scope,
    resource: checked.value.resource,
    expiresAt: ctx.now() + ctx.consentTtlMs,
  };
  ctx.pending.set(pending.id, pending);
  sendHtml(
    response,
    200,
    renderConsentPage({
      requestId: pending.id,
      csrf: pending.csrf,
      clientName: client.clientName,
      redirectUri,
      scope: pending.scope,
      resource: pending.resource,
    }),
    cors,
    consentFormAction(redirectUri),
  );
}

function redirectWithCode(
  response: ServerResponse,
  pending: PendingConsent,
  code: string,
  cors: Record<string, string>,
): void {
  const url = new URL(pending.redirectUri);
  url.searchParams.set("code", code);
  if (pending.state !== undefined) url.searchParams.set("state", pending.state);
  sendRedirect(response, url.toString(), cors);
}

function redirectDenied(
  response: ServerResponse,
  pending: PendingConsent,
  cors: Record<string, string>,
): void {
  const url = new URL(pending.redirectUri);
  url.searchParams.set("error", "access_denied");
  url.searchParams.set("error_description", "The user denied the authorization request.");
  if (pending.state !== undefined) url.searchParams.set("state", pending.state);
  sendRedirect(response, url.toString(), cors);
}

export async function authorizePost(
  ctx: OAuthContext,
  request: IncomingMessage,
  response: ServerResponse,
  cors: Record<string, string>,
): Promise<void> {
  pruneExpired(ctx);
  const raw = await readRawBody(request, 64_000);
  if (raw === undefined) {
    sendHtml(response, 400, renderErrorPage("Invalid request", "Request body too large."), cors);
    return;
  }
  const params = parseFormParams(raw, request.headers["content-type"]);
  if (!params) {
    sendHtml(response, 400, renderErrorPage("Invalid request", "Malformed form body."), cors);
    return;
  }
  const requestId = params.request_id ?? "";
  const csrf = params.csrf ?? "";
  const decision = params.decision ?? "";
  const pending = requestId ? ctx.pending.get(requestId) : undefined;
  if (!pending || pending.expiresAt <= ctx.now()) {
    if (pending) ctx.pending.delete(requestId);
    sendHtml(
      response,
      400,
      renderErrorPage("Authorization expired", "Reload the authorization page and try again."),
      cors,
    );
    return;
  }
  if (!constantTimeEqual(csrf, pending.csrf)) {
    sendHtml(
      response,
      403,
      renderErrorPage("Invalid request", "CSRF token mismatch. Reload the authorization page."),
      cors,
    );
    return;
  }
  ctx.pending.delete(requestId);
  finishConsent(ctx, pending, decision, response, cors);
}

function finishConsent(
  ctx: OAuthContext,
  pending: PendingConsent,
  decision: string,
  response: ServerResponse,
  cors: Record<string, string>,
): void {
  if (decision === "deny") {
    ctx.audit(`oauth authorize denied client=${pending.clientId}`);
    redirectDenied(response, pending, cors);
    return;
  }
  if (decision !== "approve") {
    sendHtml(response, 400, renderErrorPage("Invalid request", "Unknown decision."), cors);
    return;
  }
  const code = randomToken("graft_code_", 32);
  ctx.codes.set(code, {
    clientId: pending.clientId,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    scope: pending.scope,
    resource: pending.resource,
    expiresAt: ctx.now() + ctx.codeTtlMs,
  });
  ctx.audit(`oauth authorize approved client=${pending.clientId}`);
  redirectWithCode(response, pending, code, cors);
}
