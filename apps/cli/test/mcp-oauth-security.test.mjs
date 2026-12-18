// MCP OAuth 2.0 security paths: consent CSRF/deny/escaping, PKCE rejection, single-use and
// expiring codes, redirect/client mismatch, confidential client auth, refresh rotation,
// revoke/disconnect, Origin/CORS enforcement and proxy-header trust.
import assert from "node:assert/strict";
import test from "node:test";
import { derivePublicOrigin, resolveHttpMcpConfig } from "../dist/mcp-http-auth.js";
import {
  SECRET,
  approveAuthorization,
  authorizePath,
  codeFromRedirect,
  exchangeCode,
  httpReq,
  initializeMessage,
  issueTokens,
  mcpPost,
  pkcePair,
  postForm,
  registerClient,
  startAuthorization,
  startOAuthServer,
  tempDir,
} from "./oauth-test-helpers.mjs";

test("consent page escapes client fields, protects approve/deny with CSRF, and supports deny", async (t) => {
  const ctx = await startOAuthServer(t);
  const client = await registerClient(ctx.port, {
    client_name: "<script>alert(1)</script>",
    redirect_uris: ["https://client.example/callback"],
  });
  const pkce = pkcePair();
  const started = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
    { state: "deny-state" },
  );
  assert.equal(started.response.status, 200);
  assert.match(started.response.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(started.response.text.includes("<script>alert(1)</script>"), false);
  assert.ok(started.pending.requestId);
  assert.ok(started.pending.csrf);

  const badCsrf = await approveAuthorization(
    ctx.port,
    { requestId: started.pending.requestId, csrf: "wrong-csrf" },
    "approve",
  );
  assert.equal(badCsrf.status, 403);
  assert.equal(badCsrf.headers.location, undefined);

  const denied = await approveAuthorization(ctx.port, started.pending, "deny");
  assert.equal(denied.status, 302);
  const location = new URL(denied.headers.location);
  assert.equal(location.origin + location.pathname, "https://client.example/callback");
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "deny-state");
  assert.equal(location.searchParams.get("code"), null);

  const replayDeny = await approveAuthorization(ctx.port, started.pending, "deny");
  assert.equal(replayDeny.status, 400);

  const unknownClient = await httpReq(
    ctx.port,
    authorizePath({
      response_type: "code",
      client_id: "graft_client_unknown",
      redirect_uri: "https://client.example/callback",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    }),
  );
  assert.equal(unknownClient.status, 400);
  assert.equal(unknownClient.headers.location, undefined);

  const badRedirect = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://evil.example/callback",
    pkce,
  );
  assert.equal(badRedirect.response.status, 400);
  assert.equal(badRedirect.response.headers.location, undefined);

  const badOrigin = await httpReq(
    ctx.port,
    authorizePath({
      response_type: "code",
      client_id: client.json.client_id,
      redirect_uri: "https://client.example/callback",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    }),
    { headers: { origin: "https://evil.example" } },
  );
  assert.equal(badOrigin.status, 403);
  const evilHost = await httpReq(ctx.port, "/oauth/authorize", { host: "evil.example" });
  assert.equal(evilHost.status, 403);

  const decision = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
  );
  const invalidDecision = await approveAuthorization(ctx.port, decision.pending, "maybe");
  assert.equal(invalidDecision.status, 400);
});

test("consent page sends same-origin referrer policy, allows the redirect origin in form-action, and accepts a null-origin CSRF-valid consent POST only", async (t) => {
  const ctx = await startOAuthServer(t);
  const client = await registerClient(ctx.port, {
    redirect_uris: ["https://client.example/callback", "http://127.0.0.1:9/callback"],
  });
  const pkce = pkcePair();
  const started = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
  );
  assert.equal(started.response.status, 200);
  assert.equal(started.response.headers["referrer-policy"], "same-origin");
  const csp = started.response.headers["content-security-policy"];
  assert.match(csp, /form-action 'self' https:\/\/client\.example;/);
  assert.doesNotMatch(csp, /form-action 'self';/);
  const loopback = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "http://127.0.0.1:9/callback",
    pkce,
  );
  assert.match(
    loopback.response.headers["content-security-policy"],
    /form-action 'self' http:\/\/127\.0\.0\.1:9;/,
  );

  // Real Chrome submits a no-referrer page's form with Origin: null; a valid CSRF token passes.
  const nullApproved = await approveAuthorization(ctx.port, started.pending, "approve", {
    headers: { origin: "null" },
  });
  assert.equal(nullApproved.status, 302);
  assert.ok(codeFromRedirect(nullApproved.headers.location));

  // Null origin with a bad CSRF token is still refused.
  const second = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
  );
  const badCsrf = await approveAuthorization(
    ctx.port,
    { ...second.pending, csrf: "wrong-csrf" },
    "approve",
    { headers: { origin: "null" } },
  );
  assert.equal(badCsrf.status, 403);
  assert.equal(badCsrf.headers.location, undefined);

  // Null origin on a GET authorize or on the token endpoint stays refused.
  const getNull = await httpReq(
    ctx.port,
    authorizePath({
      response_type: "code",
      client_id: client.json.client_id,
      redirect_uri: "https://client.example/callback",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    }),
    { headers: { origin: "null" } },
  );
  assert.equal(getNull.status, 403);
  const tokenNull = await exchangeCode(
    ctx.port,
    {
      grant_type: "authorization_code",
      code: "graft_code_nope",
      redirect_uri: "https://client.example/callback",
      client_id: client.json.client_id,
      code_verifier: pkce.verifier,
    },
    { headers: { origin: "null" } },
  );
  assert.equal(tokenNull.status, 403);
});

test("authorize rejects bad response_type, PKCE method/challenge, scope and resource with state preserved", async (t) => {
  const ctx = await startOAuthServer(t);
  const client = await registerClient(ctx.port);
  const clientId = client.json.client_id;
  const redirectUri = "https://client.example/callback";
  const pkce = pkcePair();
  const base = {
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "keep-me",
  };
  const cases = [
    [
      {
        ...base,
        response_type: "token",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
      },
      "unsupported_response_type",
    ],
    [{ ...base, response_type: "code", code_challenge_method: "S256" }, "invalid_request"],
    [
      {
        ...base,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "plain",
      },
      "invalid_request",
    ],
    [
      {
        ...base,
        response_type: "code",
        code_challenge: "too-short",
        code_challenge_method: "S256",
      },
      "invalid_request",
    ],
    [
      {
        ...base,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        scope: "admin",
      },
      "invalid_scope",
    ],
    [
      {
        ...base,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        resource: "https://other.example/mcp",
      },
      "invalid_target",
    ],
  ];
  for (const [params, error] of cases) {
    const response = await httpReq(ctx.port, authorizePath(params));
    assert.equal(response.status, 302, JSON.stringify(params));
    const location = new URL(response.headers.location);
    assert.equal(location.origin + location.pathname, redirectUri);
    assert.equal(location.searchParams.get("error"), error);
    assert.equal(location.searchParams.get("state"), "keep-me");
    assert.equal(location.searchParams.get("code"), null);
  }
  const unknownRequest = await postForm(ctx.port, "/oauth/authorize", {
    request_id: "req_unknown",
    csrf: "csrf",
    decision: "approve",
  });
  assert.equal(unknownRequest.status, 400);
});

test("PKCE S256 validation, code single-use/expiry, redirect and client mismatch", async (t) => {
  let now = 1_000_000_000_000;
  const ctx = await startOAuthServer(t, {
    oauth: {
      now: () => now,
      codeTtlMs: 60_000,
      accessTtlMs: 120_000,
      refreshTtlMs: 600_000,
      consentTtlMs: 60_000,
    },
  });
  const redirect1 = "https://client.example/cb1";
  const redirect2 = "https://client.example/cb2";
  const clientA = await registerClient(ctx.port, { redirect_uris: [redirect1, redirect2] });
  const clientB = await registerClient(ctx.port, { redirect_uris: [redirect1] });
  const clientId = clientA.json.client_id;

  const freshCode = async () => {
    const pkce = pkcePair();
    const started = await startAuthorization(ctx.port, clientId, redirect1, pkce);
    const approved = await approveAuthorization(ctx.port, started.pending);
    return { pkce, code: codeFromRedirect(approved.headers.location) };
  };

  const wrongVerifier = await freshCode();
  const badPkce = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: wrongVerifier.code,
    redirect_uri: redirect1,
    client_id: clientId,
    code_verifier: pkcePair().verifier,
  });
  assert.equal(badPkce.status, 400);
  assert.equal(badPkce.json.error, "invalid_grant");
  const consumed = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: wrongVerifier.code,
    redirect_uri: redirect1,
    client_id: clientId,
    code_verifier: wrongVerifier.pkce.verifier,
  });
  assert.equal(consumed.status, 400);
  assert.equal(consumed.json.error, "invalid_grant");

  const redirectMismatch = await freshCode();
  const wrongRedirect = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: redirectMismatch.code,
    redirect_uri: redirect2,
    client_id: clientId,
    code_verifier: redirectMismatch.pkce.verifier,
  });
  assert.equal(wrongRedirect.status, 400);
  assert.equal(wrongRedirect.json.error, "invalid_grant");

  const clientMismatch = await freshCode();
  const wrongClient = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: clientMismatch.code,
    redirect_uri: redirect1,
    client_id: clientB.json.client_id,
    code_verifier: clientMismatch.pkce.verifier,
  });
  assert.equal(wrongClient.status, 400);
  assert.equal(wrongClient.json.error, "invalid_grant");

  const shortVerifier = await freshCode();
  const malformed = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: shortVerifier.code,
    redirect_uri: redirect1,
    client_id: clientId,
    code_verifier: "short",
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error, "invalid_grant");

  const missingVerifier = await freshCode();
  const missing = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: missingVerifier.code,
    redirect_uri: redirect1,
    client_id: clientId,
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, "invalid_request");

  const unsupported = await postForm(ctx.port, "/oauth/token", {
    grant_type: "client_credentials",
    client_id: clientId,
  });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error, "unsupported_grant_type");
});

test("authorization codes and pending consent expire after their short TTL", async (t) => {
  let now = 1_100_000_000_000;
  const ctx = await startOAuthServer(t, {
    oauth: { now: () => now, codeTtlMs: 60_000, consentTtlMs: 60_000 },
  });
  const redirectUri = "https://client.example/cb1";
  const client = await registerClient(ctx.port, { redirect_uris: [redirectUri] });
  const clientId = client.json.client_id;
  const pkce = pkcePair();
  const started = await startAuthorization(ctx.port, clientId, redirectUri, pkce);
  const approved = await approveAuthorization(ctx.port, started.pending);
  const code = codeFromRedirect(approved.headers.location);
  now += 61_000;
  const expiredExchange = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: pkce.verifier,
  });
  assert.equal(expiredExchange.status, 400);
  assert.equal(expiredExchange.json.error, "invalid_grant");

  const expiredConsent = await startAuthorization(ctx.port, clientId, redirectUri, pkcePair());
  now += 61_000;
  const lateApprove = await approveAuthorization(ctx.port, expiredConsent.pending);
  assert.equal(lateApprove.status, 400);
});

test("access token expiry and refresh rotation with reuse detection", async (t) => {
  let now = 2_000_000_000_000;
  const ctx = await startOAuthServer(t, {
    oauth: {
      now: () => now,
      codeTtlMs: 60_000,
      accessTtlMs: 120_000,
      refreshTtlMs: 600_000,
    },
  });
  const client = await registerClient(ctx.port);
  const issued = await issueTokens(ctx.port, { clientId: client.json.client_id });
  assert.equal(issued.token.status, 200);
  const access1 = issued.token.json.access_token;
  const refresh1 = issued.token.json.refresh_token;
  assert.equal((await mcpPost(ctx.port, initializeMessage, { token: access1 })).status, 200);

  now += 121_000;
  const expired = await mcpPost(ctx.port, initializeMessage, { token: access1 });
  assert.equal(expired.status, 401);
  assert.match(expired.headers["www-authenticate"] ?? "", /resource_metadata=/);

  const refreshed = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: refresh1,
    client_id: client.json.client_id,
  });
  assert.equal(refreshed.status, 200);
  assert.match(refreshed.json.access_token, /^graft_oauth_/);
  assert.notEqual(refreshed.json.access_token, access1);
  assert.notEqual(refreshed.json.refresh_token, refresh1);
  assert.equal(refreshed.headers["cache-control"], "no-store");
  assert.equal(
    (await mcpPost(ctx.port, initializeMessage, { token: refreshed.json.access_token })).status,
    200,
  );

  const reused = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: refresh1,
    client_id: client.json.client_id,
  });
  assert.equal(reused.status, 400);
  assert.equal(reused.json.error, "invalid_grant");

  assert.equal(
    (await mcpPost(ctx.port, initializeMessage, { token: refreshed.json.access_token })).status,
    401,
  );
  const afterReuse = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: refreshed.json.refresh_token,
    client_id: client.json.client_id,
  });
  assert.equal(afterReuse.status, 400);
  assert.equal(afterReuse.json.error, "invalid_grant");
});

test("confidential clients authenticate with client_secret_post and client_secret_basic", async (t) => {
  const ctx = await startOAuthServer(t);
  const postClient = await registerClient(ctx.port, {
    token_endpoint_auth_method: "client_secret_post",
  });
  const postId = postClient.json.client_id;
  const postSecret = postClient.json.client_secret;
  const postPkce = pkcePair();
  const postStarted = await startAuthorization(
    ctx.port,
    postId,
    "https://client.example/callback",
    postPkce,
  );
  const postApproved = await approveAuthorization(ctx.port, postStarted.pending);
  const postCode = codeFromRedirect(postApproved.headers.location);
  const tokenFields = {
    grant_type: "authorization_code",
    code: postCode,
    redirect_uri: "https://client.example/callback",
    client_id: postId,
    code_verifier: postPkce.verifier,
  };
  const noSecret = await exchangeCode(ctx.port, tokenFields);
  assert.equal(noSecret.status, 400);
  assert.equal(noSecret.json.error, "invalid_client");
  assert.equal(noSecret.text.includes(postSecret), false);
  const wrongSecret = await exchangeCode(ctx.port, { ...tokenFields, client_secret: "wrong" });
  assert.equal(wrongSecret.status, 400);
  assert.equal(wrongSecret.json.error, "invalid_client");
  const goodSecret = await exchangeCode(ctx.port, { ...tokenFields, client_secret: postSecret });
  assert.equal(goodSecret.status, 200);

  const basicClient = await registerClient(ctx.port, {
    token_endpoint_auth_method: "client_secret_basic",
  });
  const basicId = basicClient.json.client_id;
  const basicSecret = basicClient.json.client_secret;
  const basicPkce = pkcePair();
  const basicStarted = await startAuthorization(
    ctx.port,
    basicId,
    "https://client.example/callback",
    basicPkce,
  );
  const basicApproved = await approveAuthorization(ctx.port, basicStarted.pending);
  const basicCode = codeFromRedirect(basicApproved.headers.location);
  const basicFields = {
    grant_type: "authorization_code",
    code: basicCode,
    redirect_uri: "https://client.example/callback",
    code_verifier: basicPkce.verifier,
  };
  const noBasic = await exchangeCode(ctx.port, { ...basicFields, client_id: basicId });
  assert.equal(noBasic.status, 401);
  assert.equal(noBasic.json.error, "invalid_client");
  assert.match(noBasic.headers["www-authenticate"] ?? "", /^Basic/);
  const basicAuth = `Basic ${Buffer.from(`${basicId}:${basicSecret}`).toString("base64")}`;
  const withBasic = await exchangeCode(ctx.port, basicFields, {
    headers: { authorization: basicAuth },
  });
  assert.equal(withBasic.status, 200);

  const unknownClient = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: "whatever",
    redirect_uri: "https://client.example/callback",
    client_id: "graft_client_missing",
    code_verifier: pkcePair().verifier,
  });
  assert.equal(unknownClient.status, 400);
  assert.equal(unknownClient.json.error, "invalid_client");
});

test("revoke and disconnect revoke grants, reject foreign clients and never echo secrets", async (t) => {
  const ctx = await startOAuthServer(t);
  const clientA = await registerClient(ctx.port, { client_name: "Client A" });
  const clientB = await registerClient(ctx.port, { client_name: "Client B" });
  const idA = clientA.json.client_id;
  const idB = clientB.json.client_id;
  const issued = await issueTokens(ctx.port, { clientId: idA });
  const access1 = issued.token.json.access_token;
  const refresh1 = issued.token.json.refresh_token;

  const foreignRevoke = await postForm(ctx.port, "/oauth/revoke", {
    token: access1,
    client_id: idB,
  });
  assert.equal(foreignRevoke.status, 400);
  assert.equal(foreignRevoke.json.error, "invalid_client");
  assert.equal(foreignRevoke.text.includes(access1), false);
  assert.equal((await mcpPost(ctx.port, initializeMessage, { token: access1 })).status, 200);

  const unknown = await postForm(ctx.port, "/oauth/revoke", {
    token: "graft_oauth_does_not_exist",
    client_id: idA,
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.text, "");

  const badHint = await postForm(ctx.port, "/oauth/revoke", {
    token: access1,
    client_id: idA,
    token_type_hint: "weird",
  });
  assert.equal(badHint.status, 400);

  const revokeAccess = await postForm(ctx.port, "/oauth/revoke", {
    token: access1,
    client_id: idA,
    token_type_hint: "access_token",
  });
  assert.equal(revokeAccess.status, 200);
  assert.equal((await mcpPost(ctx.port, initializeMessage, { token: access1 })).status, 401);
  const refreshed = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: refresh1,
    client_id: idA,
  });
  assert.equal(refreshed.status, 200);

  const issuedB = await issueTokens(ctx.port, { clientId: idB });
  const revokeRefresh = await postForm(ctx.port, "/oauth/revoke", {
    token: issuedB.token.json.refresh_token,
    client_id: idB,
    token_type_hint: "refresh_token",
  });
  assert.equal(revokeRefresh.status, 200);
  assert.equal(
    (await mcpPost(ctx.port, initializeMessage, { token: issuedB.token.json.access_token })).status,
    401,
  );
  const refreshAfterRevoke = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: issuedB.token.json.refresh_token,
    client_id: idB,
  });
  assert.equal(refreshAfterRevoke.status, 400);

  const issuedDisconnect = await issueTokens(ctx.port, { clientId: idA });
  const accessD = issuedDisconnect.token.json.access_token;
  const refreshD = issuedDisconnect.token.json.refresh_token;
  const noAuth = await httpReq(ctx.port, "/oauth/disconnect", { method: "POST" });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers["www-authenticate"] ?? "", /^Bearer/);
  const disconnected = await httpReq(ctx.port, "/oauth/disconnect", {
    method: "POST",
    headers: { authorization: `Bearer ${accessD}` },
  });
  assert.equal(disconnected.status, 204);
  assert.equal((await mcpPost(ctx.port, initializeMessage, { token: accessD })).status, 401);
  const afterDisconnect = await exchangeCode(ctx.port, {
    grant_type: "refresh_token",
    refresh_token: refreshD,
    client_id: idA,
  });
  assert.equal(afterDisconnect.status, 400);
  const again = await httpReq(ctx.port, "/oauth/disconnect", {
    method: "POST",
    headers: { authorization: `Bearer ${accessD}` },
  });
  assert.equal(again.status, 401);
});

test("Origin/CORS rules on OAuth endpoints and trusted-proxy public origin derivation", async (t) => {
  const ctx = await startOAuthServer(t, {
    allowedHosts: ["mcp.example.com"],
    allowedOrigins: ["https://claude.ai"],
  });
  const preflight = await httpReq(ctx.port, "/oauth/register", {
    method: "OPTIONS",
    headers: {
      origin: "https://claude.ai",
      "access-control-request-method": "POST",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.allow, "GET, POST, OPTIONS");
  assert.equal(preflight.headers["access-control-allow-origin"], "https://claude.ai");
  assert.match(preflight.headers["access-control-allow-headers"] ?? "", /authorization/);
  assert.match(preflight.headers["access-control-allow-headers"] ?? "", /content-type/);

  const evilPreflight = await httpReq(ctx.port, "/oauth/register", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  });
  assert.equal(evilPreflight.status, 403);

  const allowedToken = await postForm(
    ctx.port,
    "/oauth/token",
    { grant_type: "authorization_code", client_id: "missing" },
    { headers: { origin: "https://claude.ai" } },
  );
  assert.equal(allowedToken.status, 400);
  assert.equal(allowedToken.headers["access-control-allow-origin"], "https://claude.ai");
  const evilToken = await postForm(
    ctx.port,
    "/oauth/token",
    { grant_type: "authorization_code", client_id: "missing" },
    { headers: { origin: "https://evil.example" } },
  );
  assert.equal(evilToken.status, 403);

  const client = await registerClient(ctx.port, {
    redirect_uris: ["https://client.example/callback"],
  });
  const pkce = pkcePair();
  const started = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
    { host: "mcp.example.com", resource: "https://mcp.example.com/mcp" },
  );
  assert.equal(started.response.status, 200);
  const sameOriginApprove = await approveAuthorization(ctx.port, started.pending, "approve", {
    host: "mcp.example.com",
    headers: { origin: "https://mcp.example.com" },
  });
  assert.equal(sameOriginApprove.status, 302);
  const code = codeFromRedirect(sameOriginApprove.headers.location);
  const token = await exchangeCode(
    ctx.port,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://client.example/callback",
      client_id: client.json.client_id,
      code_verifier: pkce.verifier,
    },
    { host: "mcp.example.com", headers: { origin: "https://claude.ai" } },
  );
  assert.equal(token.status, 200);
  assert.equal(token.headers["access-control-allow-origin"], "https://claude.ai");
});

test("derivePublicOrigin trusts proxy headers only from loopback and never downgrades https", async (t) => {
  const dir = await tempDir(t);
  const config = await resolveHttpMcpConfig(
    { allowedHosts: ["mcp.example.com"], tokensDirectory: dir },
    { GRAFT_MCP_HTTP_TOKEN: SECRET },
  );
  const untrusted = derivePublicOrigin(config, {
    headers: {
      host: "mcp.example.com",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "http",
    },
    socket: { remoteAddress: "203.0.113.9" },
  });
  assert.equal(untrusted, "https://mcp.example.com");
  const trusted = derivePublicOrigin(config, {
    headers: { host: "127.0.0.1:4790", "x-forwarded-host": "mcp.example.com" },
    socket: { remoteAddress: "127.0.0.1" },
  });
  assert.equal(trusted, "https://mcp.example.com");
  const untrustedHost = derivePublicOrigin(config, {
    headers: { host: "127.0.0.1:4790", "x-forwarded-host": "evil.example" },
    socket: { remoteAddress: "127.0.0.1" },
  });
  assert.equal(untrustedHost, "http://127.0.0.1:4790");
  const fixed = await resolveHttpMcpConfig(
    {
      allowedHosts: ["mcp.example.com"],
      publicUrl: "https://public.example.com",
      tokensDirectory: dir,
    },
    { GRAFT_MCP_HTTP_TOKEN: SECRET },
  );
  assert.equal(
    derivePublicOrigin(fixed, {
      headers: { host: "evil.example" },
      socket: { remoteAddress: "127.0.0.1" },
    }),
    "https://public.example.com",
  );
});
