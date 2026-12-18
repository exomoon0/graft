// MCP OAuth 2.0 + PKCE: discovery metadata, public URL/proxy derivation, dynamic registration,
// the full authorization-code flow with Bearer coexistence, and hashed 0600 token storage.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URLSearchParams } from "node:url";
import { resolveHttpMcpConfig } from "../dist/mcp-http-auth.js";
import {
  SECRET,
  exchangeCode,
  httpReq,
  initializeMessage,
  issueTokens,
  mcpPost,
  pkcePair,
  registerClient,
  startAuthorization,
  startOAuthServer,
  tempDir,
} from "./oauth-test-helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function waitForStdout(child, getText, pattern, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = pattern.exec(getText());
    if (match) return match;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`CLI did not print ${pattern}: ${getText().slice(-400)}`);
}

test("OAuth discovery metadata, protected-resource 401 challenge and Host/Origin/proxy rules", async (t) => {
  const ctx = await startOAuthServer(t, { allowedHosts: ["mcp.example.com"] });
  const host = "mcp.example.com";

  const resource = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", { host });
  assert.equal(resource.status, 200);
  assert.equal(resource.json.resource, "https://mcp.example.com/mcp");
  assert.deepEqual(resource.json.authorization_servers, ["https://mcp.example.com"]);
  assert.deepEqual(resource.json.scopes_supported, ["mcp"]);
  assert.deepEqual(resource.json.bearer_methods_supported, ["header"]);

  const resourcePath = await httpReq(ctx.port, "/.well-known/oauth-protected-resource/mcp", {
    host,
  });
  assert.equal(resourcePath.status, 200);
  assert.equal(resourcePath.json.resource, "https://mcp.example.com/mcp");

  const metadata = await httpReq(ctx.port, "/.well-known/oauth-authorization-server", { host });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.json.issuer, "https://mcp.example.com");
  assert.equal(metadata.json.authorization_endpoint, "https://mcp.example.com/oauth/authorize");
  assert.equal(metadata.json.token_endpoint, "https://mcp.example.com/oauth/token");
  assert.equal(metadata.json.registration_endpoint, "https://mcp.example.com/oauth/register");
  assert.equal(metadata.json.revocation_endpoint, "https://mcp.example.com/oauth/revoke");
  assert.deepEqual(metadata.json.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(metadata.json.response_types_supported, ["code"]);
  assert.ok(metadata.json.grant_types_supported.includes("authorization_code"));
  assert.ok(metadata.json.grant_types_supported.includes("refresh_token"));
  assert.ok(metadata.json.token_endpoint_auth_methods_supported.includes("none"));
  assert.equal(metadata.headers["cache-control"], "no-store");

  const metadataPath = await httpReq(ctx.port, "/.well-known/oauth-authorization-server/mcp", {
    host,
  });
  assert.equal(metadataPath.status, 200);
  assert.equal(metadataPath.json.issuer, "https://mcp.example.com");

  const unauth = await mcpPost(ctx.port, initializeMessage, { host });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers["www-authenticate"] ?? "", /^Bearer realm="graft-mcp"/);
  assert.match(
    unauth.headers["www-authenticate"] ?? "",
    /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource"/,
  );

  assert.equal(
    (await httpReq(ctx.port, "/.well-known/oauth-protected-resource", { host: "evil.example" }))
      .status,
    403,
  );
  assert.equal((await mcpPost(ctx.port, initializeMessage, { host: "evil.example" })).status, 403);
  const evilOrigin = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", {
    host,
    headers: { origin: "https://evil.example" },
  });
  assert.equal(evilOrigin.status, 403);
  const evilPreflight = await httpReq(ctx.port, "/mcp", {
    method: "OPTIONS",
    host: "evil.example",
    headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" },
  });
  assert.equal(evilPreflight.status, 403);

  const loopback = await httpReq(ctx.port, "/.well-known/oauth-protected-resource");
  assert.equal(loopback.status, 200);
  assert.equal(loopback.json.resource, `${ctx.origin}/mcp`);
  assert.deepEqual(loopback.json.authorization_servers, [ctx.origin]);

  const downgrade = await httpReq(ctx.port, "/.well-known/oauth-authorization-server", {
    host,
    headers: { "x-forwarded-proto": "http" },
  });
  assert.equal(downgrade.status, 200);
  assert.equal(downgrade.json.issuer, "https://mcp.example.com");

  const forwarded = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", {
    host: `127.0.0.1:${ctx.port}`,
    headers: { "x-forwarded-host": "mcp.example.com", "x-forwarded-proto": "https" },
  });
  assert.equal(forwarded.status, 200);
  assert.equal(forwarded.json.resource, "https://mcp.example.com/mcp");

  const untrustedForward = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", {
    host: `127.0.0.1:${ctx.port}`,
    headers: { "x-forwarded-host": "evil.example" },
  });
  assert.equal(untrustedForward.status, 200);
  assert.equal(untrustedForward.json.resource, `${ctx.origin}/mcp`);
});

test("--public-url / GRAFT_MCP_PUBLIC_URL sets the advertised origin and stays fail-closed", async (t) => {
  const home = await tempDir(t);
  const config = await resolveHttpMcpConfig(
    {
      allowedHosts: ["other.example.com"],
      publicUrl: "https://public.example.com",
      tokensDirectory: home,
    },
    { GRAFT_MCP_HTTP_TOKEN: SECRET },
  );
  assert.equal(config.publicUrl, "https://public.example.com");
  assert.ok(config.allowedHosts.has("public.example.com"));

  const subpath = await resolveHttpMcpConfig(
    { publicUrl: "https://public.example.com/graft-mcp/", tokensDirectory: home },
    { GRAFT_MCP_HTTP_TOKEN: SECRET },
  );
  assert.equal(subpath.publicUrl, "https://public.example.com/graft-mcp");
  assert.ok(subpath.allowedHosts.has("public.example.com"));
  await assert.rejects(
    resolveHttpMcpConfig(
      { publicUrl: "https://public.example.com/path?x=1", tokensDirectory: home },
      { GRAFT_MCP_HTTP_TOKEN: SECRET },
    ),
    /Invalid public URL/,
  );
  await assert.rejects(
    resolveHttpMcpConfig(
      { publicUrl: "ftp://public.example.com", tokensDirectory: home },
      { GRAFT_MCP_HTTP_TOKEN: SECRET },
    ),
    /Invalid public URL/,
  );
  await assert.rejects(
    resolveHttpMcpConfig({ publicUrl: "https://public.example.com", tokensDirectory: home }, {}),
    /without a token/,
  );

  const ctx = await startOAuthServer(t, { publicUrl: "https://public.example.com" });
  const viaPublic = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", {
    host: "public.example.com",
  });
  assert.equal(viaPublic.status, 200);
  assert.equal(viaPublic.json.resource, "https://public.example.com/mcp");
  const viaLoopback = await httpReq(ctx.port, "/.well-known/oauth-authorization-server");
  assert.equal(viaLoopback.json.issuer, "https://public.example.com");
  const unauth = await mcpPost(ctx.port, initializeMessage, { host: "public.example.com" });
  assert.equal(unauth.status, 401);
  assert.match(
    unauth.headers["www-authenticate"] ?? "",
    /resource_metadata="https:\/\/public\.example\.com\/\.well-known\/oauth-protected-resource"/,
  );
});

test("--public-url subpath serves MCP at that path with matching discovery, resource and well-known paths", async (t) => {
  const ctx = await startOAuthServer(t, { publicUrl: "https://host.example/graft-mcp" });
  const host = "host.example";
  const resource = await httpReq(ctx.port, "/.well-known/oauth-protected-resource", { host });
  assert.equal(resource.status, 200);
  assert.equal(resource.json.resource, "https://host.example/graft-mcp");
  assert.deepEqual(resource.json.authorization_servers, ["https://host.example/graft-mcp"]);
  const pathWellKnown = await httpReq(ctx.port, "/.well-known/oauth-protected-resource/graft-mcp", {
    host,
  });
  assert.equal(pathWellKnown.status, 200);
  assert.equal(pathWellKnown.json.resource, "https://host.example/graft-mcp");
  const authWellKnown = await httpReq(
    ctx.port,
    "/.well-known/oauth-authorization-server/graft-mcp",
    { host },
  );
  assert.equal(authWellKnown.status, 200);
  assert.equal(authWellKnown.json.issuer, "https://host.example/graft-mcp");
  assert.equal(
    authWellKnown.json.authorization_endpoint,
    "https://host.example/graft-mcp/oauth/authorize",
  );
  const metadata = await httpReq(ctx.port, "/.well-known/oauth-authorization-server", { host });
  assert.equal(metadata.json.token_endpoint, "https://host.example/graft-mcp/oauth/token");
  // A reverse proxy that does not strip the public subpath is routed too.
  const prefixed = await httpReq(ctx.port, "/graft-mcp/.well-known/oauth-protected-resource", {
    host,
  });
  assert.equal(prefixed.status, 200);
  assert.equal(prefixed.json.resource, "https://host.example/graft-mcp");
  const unauth = await mcpPost(ctx.port, initializeMessage, { host });
  assert.equal(unauth.status, 401);
  assert.match(
    unauth.headers["www-authenticate"] ?? "",
    /resource_metadata="https:\/\/host\.example\/\.well-known\/oauth-protected-resource\/graft-mcp"/,
  );

  const client = await registerClient(
    ctx.port,
    { redirect_uris: ["https://client.example/callback"] },
    { host },
  );
  assert.equal(client.status, 201);
  const pkce = pkcePair();
  const started = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
    {
      host,
      resource: "https://host.example/graft-mcp",
      headers: { origin: "https://host.example" },
    },
  );
  assert.equal(started.response.status, 200, started.response.text);
  assert.match(
    started.response.headers["content-security-policy"],
    /form-action 'self' https:\/\/client\.example;/,
  );
  const prefixedAuthorize = await httpReq(
    ctx.port,
    `/graft-mcp/oauth/authorize?${new URLSearchParams(started.params).toString()}`,
    { host },
  );
  assert.equal(prefixedAuthorize.status, 200, prefixedAuthorize.text);
  const wrong = await startAuthorization(
    ctx.port,
    client.json.client_id,
    "https://client.example/callback",
    pkce,
    { host, resource: "https://host.example/other" },
  );
  assert.equal(wrong.response.status, 302);
  assert.equal(
    new URL(wrong.response.headers.location).searchParams.get("error"),
    "invalid_target",
  );
});

test("CLI --public-url validates, refuses no-token exposure and advertises the configured origin", async (t) => {
  const home = await tempDir(t);
  const env = {
    ...process.env,
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "sites"),
  };
  const bad = spawnSync(
    process.execPath,
    [cli, "mcp", "--http", "--public-url", "https://example.com/path?x=1", "--port", "0"],
    { encoding: "utf8", timeout: 20_000, env: { ...env, GRAFT_MCP_HTTP_TOKEN: SECRET } },
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Invalid public URL/);

  const noTokenEnv = { ...env };
  delete noTokenEnv.GRAFT_MCP_HTTP_TOKEN;
  const refused = spawnSync(
    process.execPath,
    [cli, "mcp", "--http", "--public-url", "https://public.example.com", "--port", "0"],
    { encoding: "utf8", timeout: 20_000, env: noTokenEnv },
  );
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /without a token/);

  const child = spawn(
    process.execPath,
    [cli, "mcp", "--http", "--public-url", "https://public.example.com", "--port", "0"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...env, GRAFT_MCP_HTTP_TOKEN: SECRET } },
  );
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const match = await waitForStdout(
    child,
    () => stdout,
    /MCP \(Streamable HTTP\) at http:\/\/127\.0\.0\.1:(\d+)\/mcp/,
  );
  const port = Number(match[1]);
  const metadata = await httpReq(port, "/.well-known/oauth-authorization-server", {
    host: "public.example.com",
  });
  assert.equal(metadata.status, 200, stderr);
  assert.equal(metadata.json.issuer, "https://public.example.com");
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
});

test("dynamic client registration validates metadata and stores only hashed secrets at 0600", async (t) => {
  const ctx = await startOAuthServer(t);
  const created = await registerClient(ctx.port, {
    client_name: "ChatGPT Connector",
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  });
  assert.equal(created.status, 201);
  assert.match(created.json.client_id, /^graft_client_/);
  assert.equal(created.json.client_secret, undefined);
  assert.equal(created.json.token_endpoint_auth_method, "none");
  assert.deepEqual(created.json.redirect_uris, [
    "https://chatgpt.com/connector_platform_oauth_redirect",
  ]);
  assert.deepEqual(created.json.response_types, ["code"]);
  assert.ok(created.json.grant_types.includes("authorization_code"));
  assert.ok(created.json.grant_types.includes("refresh_token"));
  assert.equal(created.json.scope, "mcp");
  assert.equal(typeof created.json.client_id_issued_at, "number");

  const confidential = await registerClient(ctx.port, {
    client_name: "Confidential Client",
    token_endpoint_auth_method: "client_secret_post",
  });
  assert.equal(confidential.status, 201);
  assert.match(confidential.json.client_secret, /^graft_secret_/);
  assert.equal(confidential.json.client_secret_expires_at, 0);

  const raw = await readFile(join(ctx.dir, "mcp-oauth.json"), "utf8");
  assert.equal((await stat(join(ctx.dir, "mcp-oauth.json"))).mode & 0o777, 0o600);
  assert.equal(raw.includes(confidential.json.client_secret), false);
  assert.equal(raw.includes(confidential.json.client_id), true);
  assert.match(raw, /"secretHash"/);

  const invalidCases = [
    [{ redirect_uris: [] }, /redirect_uris/],
    [{ redirect_uris: ["http://evil.example/cb"] }, /redirect_uris/],
    [{ redirect_uris: ["https://client.example/cb#frag"] }, /redirect_uris/],
    [{ redirect_uris: ["javascript:alert(1)"] }, /redirect_uris/],
    [
      { redirect_uris: ["https://client.example/cb", "https://client.example/cb"] },
      /redirect_uris/,
    ],
    [{ grant_types: ["implicit"] }, /grant_types/],
    [{ response_types: ["token"] }, /response_types/],
    [{ token_endpoint_auth_method: "private_key_jwt" }, /token_endpoint_auth_method/],
    [{ scope: "admin" }, /scope/],
  ];
  for (const [override, pattern] of invalidCases) {
    const response = await registerClient(ctx.port, override);
    assert.equal(response.status, 400, JSON.stringify(override));
    assert.equal(response.json.error, "invalid_client_metadata");
    assert.match(response.json.error_description, pattern);
  }
  const notObject = await httpReq(ctx.port, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "[]",
  });
  assert.equal(notObject.status, 400);
  assert.equal(notObject.json.error, "invalid_client_metadata");
  const wrongMethod = await httpReq(ctx.port, "/oauth/register");
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, "POST");
});

test("full OAuth code + PKCE flow works on /mcp alongside static Bearer auth", async (t) => {
  const ctx = await startOAuthServer(t);
  const client = await registerClient(ctx.port, {
    client_name: "Claude Web",
    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
  });
  const issued = await issueTokens(ctx.port, {
    clientId: client.json.client_id,
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    state: "state-xyz",
  });
  assert.equal(issued.started.response.status, 200);
  assert.equal(issued.started.response.headers["cache-control"], "no-store");
  assert.match(
    issued.started.response.headers["content-security-policy"] ?? "",
    /frame-ancestors 'none'/,
  );
  assert.equal(issued.started.response.headers["x-frame-options"], "DENY");
  assert.match(issued.started.response.text, /Claude Web/);
  assert.equal(issued.approved.status, 302);
  assert.equal(issued.approved.headers["cache-control"], "no-store");
  const location = new URL(issued.approved.headers.location);
  assert.equal(location.origin + location.pathname, "https://claude.ai/api/mcp/auth_callback");
  assert.equal(location.searchParams.get("state"), "state-xyz");
  assert.equal(location.searchParams.get("code"), issued.code);

  assert.equal(issued.token.status, 200);
  assert.match(issued.token.json.access_token, /^graft_oauth_/);
  assert.match(issued.token.json.refresh_token, /^graft_refresh_/);
  assert.equal(issued.token.json.token_type, "Bearer");
  assert.equal(issued.token.json.scope, "mcp");
  assert.equal(issued.token.json.expires_in, 3600);
  assert.equal(issued.token.headers["cache-control"], "no-store");

  const replay = await exchangeCode(ctx.port, {
    grant_type: "authorization_code",
    code: issued.code,
    redirect_uri: issued.redirectUri,
    client_id: client.json.client_id,
    code_verifier: issued.pkce.verifier,
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, "invalid_grant");

  const access = issued.token.json.access_token;
  const init = await mcpPost(ctx.port, initializeMessage, { token: access });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  const session = init.headers["mcp-session-id"];
  assert.ok(session);

  const foreignBearer = await mcpPost(
    ctx.port,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { token: SECRET, session },
  );
  assert.equal(foreignBearer.status, 403);

  const own = await mcpPost(
    ctx.port,
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    { token: access, session },
  );
  assert.equal(own.status, 200);
  assert.deepEqual(own.json.result.tools, [{ name: "echo" }]);

  const bearer = await mcpPost(ctx.port, initializeMessage, { token: SECRET });
  assert.equal(bearer.status, 200);
  const wrong = await mcpPost(ctx.port, initializeMessage, { token: "wrong-token" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.headers["www-authenticate"] ?? "", /resource_metadata=/);

  const stored = await readFile(join(ctx.dir, "mcp-oauth.json"), "utf8");
  assert.equal((await stat(join(ctx.dir, "mcp-oauth.json"))).mode & 0o777, 0o600);
  for (const secret of [
    access,
    issued.token.json.refresh_token,
    issued.code,
    issued.pkce.verifier,
    issued.started.pending.csrf,
  ]) {
    assert.equal(stored.includes(secret), false);
  }
  const logs = ctx.audit.join("\n");
  for (const secret of [
    access,
    issued.token.json.refresh_token,
    issued.code,
    issued.pkce.verifier,
    issued.started.pending.csrf,
    SECRET,
  ]) {
    assert.equal(logs.includes(secret), false);
  }
  assert.match(logs, /oauth register/);
  assert.match(logs, /oauth authorize approved/);
  assert.match(logs, /oauth token issued/);
});
