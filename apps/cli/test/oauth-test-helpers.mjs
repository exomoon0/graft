/* global URLSearchParams */
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHttpMcpConfig } from "../dist/mcp-http-auth.js";
import { serveMcpHttp } from "../dist/mcp-http.js";

export const SECRET = "test-oauth-bearer-secret";

export async function tempDir(t, prefix = "graft-oauth-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function stubReceive(message, send) {
  if (message.id === undefined) return Promise.resolve();
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "oauth-test", version: "0" },
      },
    });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo" }] } });
  } else {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
  return Promise.resolve();
}

export async function startOAuthServer(t, options = {}) {
  const dir = options.dir ?? (await tempDir(t));
  const token = options.token ?? SECRET;
  const config = await resolveHttpMcpConfig(
    {
      port: 0,
      host: "127.0.0.1",
      allowedHosts: options.allowedHosts ?? [],
      allowedOrigins: options.allowedOrigins ?? [],
      ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
      tokensDirectory: dir,
    },
    { GRAFT_MCP_HTTP_TOKEN: token },
  );
  const audit = [];
  const server = await serveMcpHttp({
    port: 0,
    host: "127.0.0.1",
    config,
    tokensDirectory: dir,
    audit: (line) => audit.push(line),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    receive: options.receive ?? stubReceive,
  });
  t.after(() => server.close());
  const parsed = new URL(server.url);
  const port = Number(parsed.port);
  return { server, port, origin: `http://127.0.0.1:${port}`, token, dir, audit, config };
}

export function httpReq(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (options.host) headers.host = options.host;
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      headers[key.toLowerCase()] = value;
    }
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: options.method ?? "GET", headers },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

export function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

export function postForm(port, path, fields, options = {}) {
  return httpReq(port, path, {
    ...options,
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(options.headers ?? {}),
    },
    body: formBody(fields),
  });
}

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function registerClient(port, overrides = {}, options = {}) {
  const body = {
    client_name: "Test Client",
    redirect_uris: ["https://client.example/callback"],
    ...overrides,
  };
  return httpReq(port, "/oauth/register", {
    ...options,
    method: "POST",
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
    body: JSON.stringify(body),
  });
}

export function authorizePath(params) {
  return `/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

export function pendingFromHtml(html) {
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  return { requestId, csrf };
}

export async function startAuthorization(port, clientId, redirectUri, pkce, options = {}) {
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    state: options.state ?? "state-abc",
    ...(options.resource ? { resource: options.resource } : {}),
    ...(options.extra ?? {}),
  };
  const response = await httpReq(port, authorizePath(params), {
    ...(options.host ? { host: options.host } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  });
  return { response, params, pending: pendingFromHtml(response.text) };
}

export async function approveAuthorization(port, pending, decision = "approve", options = {}) {
  return postForm(
    port,
    "/oauth/authorize",
    { request_id: pending.requestId, csrf: pending.csrf, decision },
    options,
  );
}

export function codeFromRedirect(location) {
  if (!location) return undefined;
  return new URL(location).searchParams.get("code") ?? undefined;
}

export async function exchangeCode(port, fields, options = {}) {
  return postForm(port, "/oauth/token", fields, options);
}

export async function issueTokens(port, options) {
  const pkce = options.pkce ?? pkcePair();
  const redirectUri = options.redirectUri ?? "https://client.example/callback";
  const hostOption = options.host ? { host: options.host } : {};
  const headerOption = options.headers ? { headers: options.headers } : {};
  const requestOption = { ...hostOption, ...headerOption };
  const started = await startAuthorization(port, options.clientId, redirectUri, pkce, {
    ...requestOption,
    ...(options.resource ? { resource: options.resource } : {}),
    ...(options.state ? { state: options.state } : {}),
  });
  if (started.response.status !== 200) {
    throw new Error(
      `authorize GET failed: ${started.response.status} ${started.response.text.slice(0, 300)}`,
    );
  }
  const approved = await approveAuthorization(port, started.pending, "approve", requestOption);
  const code = codeFromRedirect(approved.headers.location);
  if (!code)
    throw new Error(`no code in redirect: ${approved.status} ${approved.headers.location}`);
  const fields = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: options.clientId,
    code_verifier: pkce.verifier,
    ...(options.clientSecret ? { client_secret: options.clientSecret } : {}),
  };
  const token = await exchangeCode(port, fields, requestOption);
  return { pkce, redirectUri, started, approved, code, token };
}

export async function mcpPost(port, body, options = {}) {
  return httpReq(port, "/mcp", {
    ...options,
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.session ? { "mcp-session-id": options.session } : {}),
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

export const initializeMessage = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "oauth-test", version: "0" },
  },
};
