// Shared route + standalone loopback HTTP surface for one-tap remote-view links. GET shows a redacted preview for an opaque
// request id; POST (JSON, same Origin, allowed Host, trusted proxy only when configured) exchanges
// it for a short-lived viewer session token. The token is returned in JSON and never appears in a
// URL. Viewer sessions use a separate principal/scope from the core WebSocket token.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { HttpError, readJsonBody, sendJson } from "./http-util.js";
import { hostIdentity } from "./host-identity.js";
import {
  REMOTE_SESSION_DEFAULT_TTL_SECONDS,
  loadRemoteSessionSecret,
  normalizeRemoteViewBaseUrl,
  signViewerSessionToken,
  verifyViewerSessionToken,
} from "./remote-session-token.js";
import {
  RemoteViewStore,
  RemoteViewStoreError,
  type RemoteViewPreview,
  type RemoteViewRecord,
} from "./remote-view-store.js";
import {
  bearerToken,
  guardRemoteRequest,
  parseProxySecurityConfig,
  type ProxySecurityConfig,
} from "./trusted-proxy.js";

export const REMOTE_VIEW_CONNECTION_FILE = "remote-view-connection.json";
const REQUEST_PATH =
  /^\/remote-view\/requests\/([A-Za-z0-9_-]{16,64})(?:\/(preview|exchange|session))?$/;

export interface RemoteViewInteractiveBridge {
  /** Opens the interactive session for this exact request (profile + tab), never a fallback. */
  openRequest(record: RemoteViewRecord): Promise<{
    sessionId: string;
    token: string;
    expiresAt: number;
  }>;
}

export interface RemoteViewServerOptions {
  directory: string;
  /** Owning host name; requests bound to another host fail closed. */
  hostName?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  port?: number;
  publicBaseUrl?: string;
  tokenTtlSeconds?: number;
  /** Mounted inside the interactive remote-view server: exchange bridges to an rv1 session. */
  interactive?: RemoteViewInteractiveBridge;
}

export interface RemoteViewServer {
  url: string;
  port: number;
  publicBaseUrl: string;
  close(): Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function previewHtml(preview: RemoteViewPreview): string {
  const fields = [
    ["Site", preview.site || "(not available)"],
    ["Kind", preview.kind],
    ["Title", preview.title],
    ["Message", preview.message],
    ["Address", preview.url || "(not available)"],
    ["Waiting since", preview.since],
    ["Expires", preview.expiresAt],
  ]
    .map(
      ([label, value]) =>
        `<tr><th>${escapeHtml(String(label))}</th><td>${escapeHtml(String(value))}</td></tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Graft request</title>
<style>body{font:16px system-ui,sans-serif;margin:0;padding:24px;background:#f6f7f9;color:#111}
main{max-width:640px;margin:0 auto;background:#fff;border:1px solid #ddd;border-radius:12px;padding:20px}
th{text-align:left;vertical-align:top;padding:6px 12px 6px 0;color:#555;font-weight:600}td{padding:6px 0;overflow-wrap:anywhere}
button{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid #222;background:#111;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#111}p.note{color:#555;font-size:14px}</style></head>
<body><main><h1>Graft needs you</h1><table>${fields}</table>
<p class="note">This preview is redacted. Confirming exchanges the request for a short-lived viewer session; the token is returned only in the POST response.</p>
<button id="open">Open in Graft</button> <button id="dismiss" class="secondary">Dismiss</button>
<p id="status" role="status"></p></main>
<script>
const status = document.getElementById("status");
async function send(action) {
  status.textContent = "Working...";
  try {
    const response = await fetch(location.pathname + "/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
      credentials: "same-origin"
    });
    const body = await response.json();
    status.textContent = response.ok ? (action === "open" ? "Viewer session ready (expires " + body.expiresAt + ")." : "Dismissed.") : (body.error || "Request failed");
    if (response.ok && action === "open") {
      document.getElementById("open").disabled = true;
      if (body.viewerUrl) location.href = body.viewerUrl;
    }
  } catch (error) { status.textContent = "Request failed"; }
}
document.getElementById("open").addEventListener("click", () => send("open"));
document.getElementById("dismiss").addEventListener("click", () => send("dismiss"));
</script></body></html>`;
}

function errorStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof RemoteViewStoreError)
    return error.code === "not_found"
      ? 404
      : error.code === "expired"
        ? 410
        : error.code === "opened"
          ? 409
          : 400;
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 600) return status;
  }
  return 500;
}

function sendError(response: ServerResponse, error: unknown): void {
  const status = errorStatus(error);
  const message =
    error instanceof HttpError || error instanceof RemoteViewStoreError
      ? error.message
      : error &&
          typeof error === "object" &&
          "message" in error &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "request failed";
  if (!response.headersSent) sendJson(response, status, { error: message });
  else response.end();
}

/** Reads and verifies a viewer-only session from Authorization: Bearer; query tokens are ignored. */
export function viewerPrincipalFromRequest(
  request: Pick<IncomingMessage, "headers">,
  secret: string,
  now = new Date(),
): { requestId: string; expiresAt: string } | undefined {
  const token = bearerToken(request.headers);
  if (!token) return undefined;
  try {
    const payload = verifyViewerSessionToken(token, secret, now);
    return { requestId: payload.sub, expiresAt: new Date(payload.exp * 1000).toISOString() };
  } catch {
    return undefined;
  }
}

interface RouteContext {
  options: RemoteViewServerOptions;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  store: RemoteViewStore;
  security: ProxySecurityConfig;
  publicBase?: string;
}

function guardOptionsFor(ctx: RouteContext, method: string, action: string | undefined) {
  const base = ctx.publicBase ? new URL(ctx.publicBase) : undefined;
  return {
    ...(base ? { publicOrigin: base.origin, allowedHosts: [base.host] } : {}),
    mutating: method === "POST",
    // Preview HTML may be opened from a notification (a cross-site top-level navigation).
    // JSON/session endpoints stay same-origin.
    allowCrossSiteNavigation: method === "GET" && action === undefined,
  };
}

async function sendPreviewHtml(
  ctx: RouteContext,
  requestId: string,
  response: ServerResponse,
): Promise<void> {
  const preview = await ctx.store.preview(requestId, ctx.now());
  const html = previewHtml(preview);
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  response.end(html);
}

async function sendPreviewJson(
  ctx: RouteContext,
  requestId: string,
  response: ServerResponse,
): Promise<void> {
  const preview = await ctx.store.preview(requestId, ctx.now());
  sendJson(response, 200, preview);
}

async function sendSession(
  ctx: RouteContext,
  requestId: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  // A viewer session is a separate principal from the core WebSocket token: only a signed
  // remote-view token in Authorization: Bearer is accepted here, never a query string token.
  const secret = await loadRemoteSessionSecret(ctx.options.directory, ctx.env);
  const viewer = viewerPrincipalFromRequest(request, secret, ctx.now());
  if (!viewer || viewer.requestId !== requestId)
    throw new HttpError(401, "viewer session required");
  const preview = await ctx.store.preview(requestId, ctx.now());
  sendJson(response, 200, {
    ok: true,
    viewer: viewer.requestId,
    expiresAt: viewer.expiresAt,
    preview,
  });
}

async function exchangeRequest(
  ctx: RouteContext,
  requestId: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(request);
  const requested = body.action;
  if (requested !== "open" && requested !== "dismiss")
    throw new HttpError(400, 'Expected JSON {action: "open"|"dismiss"}');
  const existing = await ctx.store.lookup(requestId, ctx.now());
  const hostName = ctx.options.hostName ?? hostIdentity(ctx.env);
  if (existing.host && existing.host !== hostName)
    throw new HttpError(
      403,
      `HOST_MISMATCH: request belongs to host ${existing.host}, not ${hostName}`,
    );
  const record = await ctx.store.exchange(requestId, requested, ctx.now());
  if (requested === "dismiss") {
    // Dismissing never mints a viewer session token.
    sendJson(response, 200, { ok: true, action: "dismiss", requestId: record.requestId });
    return;
  }
  if (ctx.options.interactive) {
    // Bridge the one-tap exchange straight into the interactive viewer's rv1 session for this
    // exact profile + tab. The cookie carries the session; the token is never in a URL.
    const created = await ctx.options.interactive.openRequest(record);
    const maxAge = Math.max(1, Math.ceil((created.expiresAt - ctx.now().getTime()) / 1000));
    response.setHeader(
      "set-cookie",
      `graft_rv_session=${created.token}; Path=/remote-view; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
    );
    sendJson(response, 200, {
      ok: true,
      action: requested,
      requestId: record.requestId,
      sessionToken: created.token,
      tokenType: "Bearer",
      sessionId: created.sessionId,
      expiresAt: new Date(created.expiresAt).toISOString(),
      viewerUrl: "/remote-view",
    });
    return;
  }
  const secret = await loadRemoteSessionSecret(ctx.options.directory, ctx.env);
  const ttl = ctx.options.tokenTtlSeconds ?? REMOTE_SESSION_DEFAULT_TTL_SECONDS;
  const signed = signViewerSessionToken(secret, record.requestId, {
    ttlSeconds: ttl,
    now: ctx.now(),
  });
  sendJson(response, 200, {
    ok: true,
    action: requested,
    requestId: record.requestId,
    sessionToken: signed.token,
    tokenType: "Bearer",
    expiresAt: signed.expiresAt,
  });
}

async function dispatch(
  ctx: RouteContext,
  method: string,
  action: string | undefined,
  requestId: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (method === "GET" && action === undefined) return sendPreviewHtml(ctx, requestId, response);
  if (method === "GET" && action === "preview") return sendPreviewJson(ctx, requestId, response);
  if (method === "GET" && action === "session")
    return sendSession(ctx, requestId, request, response);
  if (method === "POST" && action === "exchange")
    return exchangeRequest(ctx, requestId, request, response);
  throw new HttpError(405, "method not allowed");
}

async function route(
  ctx: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = String(request.method ?? "GET").toUpperCase();
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const match = REQUEST_PATH.exec(url.pathname);
  const requestId = match?.[1];
  if (!match || !requestId) throw new HttpError(404, "not found");
  const action = match[2];
  const guard = guardRemoteRequest(request, ctx.security, guardOptionsFor(ctx, method, action));
  if (guard) throw new HttpError(guard.status, guard.error);
  await dispatch(ctx, method, action, requestId, request, response);
}

function listenLoopback(
  server: ReturnType<typeof createServer>,
  port: number,
): Promise<AddressInfo> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  }).then(() => server.address() as AddressInfo);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function localSecurity(
  security: ProxySecurityConfig,
  port: number,
  bindHost?: string,
): ProxySecurityConfig {
  const hosts = [
    ...security.allowedHosts,
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ];
  const trimmedBind = bindHost?.trim();
  const nonLoopback =
    trimmedBind &&
    trimmedBind !== "127.0.0.1" &&
    trimmedBind !== "localhost" &&
    trimmedBind !== "::1" &&
    trimmedBind !== "[::1]";
  if (nonLoopback) hosts.push(`${formatHostForUrl(trimmedBind)}:${port}`.toLowerCase());
  const next: ProxySecurityConfig = {
    ...security,
    allowedHosts: [...new Set(hosts)],
  };
  if (nonLoopback) delete next.publicOrigin;
  else next.publicOrigin = `http://127.0.0.1:${port}`;
  return next;
}

async function writeConnectionFile(directory: string, value: unknown): Promise<void> {
  const connectionPath = join(directory, REMOTE_VIEW_CONNECTION_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => undefined);
  await writeFile(connectionPath + ".tmp", JSON.stringify(value), { mode: 0o600 })
    .then(() => rename(connectionPath + ".tmp", connectionPath))
    .catch(() => undefined);
}

export interface RemoteViewRequestRoute {
  /** Updates the Host allowlist when the server binds a concrete port (and optional bind host). */
  setPort(port: number, bindHost?: string): void;
  /** Handles one `/remote-view/requests/<id>...` request, writing the response or an error. */
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

/**
 * Shared one-tap request route: preview HTML/JSON, POST exchange for a viewer token, and viewer
 * session checks. It is mounted both by the standalone preview server and inside the daemon's
 * interactive remote-view server so one loopback listener serves both surfaces.
 */
export function createRemoteViewRequestRoute(
  options: RemoteViewServerOptions,
): RemoteViewRequestRoute {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const configuredBase = options.publicBaseUrl ?? env.GRAFT_REMOTE_VIEW_BASE_URL;
  const publicBase = configuredBase ? normalizeRemoteViewBaseUrl(configuredBase) : undefined;
  let security: ProxySecurityConfig;
  try {
    security = parseProxySecurityConfig(env);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid proxy configuration";
    throw new Error(message, { cause: error });
  }
  const ctx: RouteContext = {
    options,
    env,
    now,
    store: new RemoteViewStore(options.directory, () => now().getTime()),
    security,
    ...(publicBase ? { publicBase } : {}),
  };
  return {
    setPort(port: number, bindHost?: string): void {
      if (!publicBase) ctx.security = localSecurity(security, port, bindHost);
    },
    handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      return route(ctx, request, response).catch((error: unknown) => sendError(response, error));
    },
  };
}

export async function startRemoteViewServer(
  options: RemoteViewServerOptions,
): Promise<RemoteViewServer> {
  const env = options.env ?? process.env;
  const configuredBase = options.publicBaseUrl ?? env.GRAFT_REMOTE_VIEW_BASE_URL;
  const publicBase = configuredBase ? normalizeRemoteViewBaseUrl(configuredBase) : undefined;
  const requestRoute = createRemoteViewRequestRoute(options);
  const server = createServer((request, response) => {
    void requestRoute.handle(request, response);
  });
  const port = options.port ?? Number(env.GRAFT_REMOTE_VIEW_PORT ?? 0);
  const address = await listenLoopback(server, port);
  requestRoute.setPort(address.port);
  const localBase = `http://127.0.0.1:${address.port}`;
  const effectiveBase = publicBase ?? localBase;
  await writeConnectionFile(options.directory, {
    url: effectiveBase,
    localUrl: localBase,
    port: address.port,
    pid: process.pid,
  });
  const connectionPath = join(options.directory, REMOTE_VIEW_CONNECTION_FILE);
  let closed = false;
  return {
    url: effectiveBase,
    port: address.port,
    publicBaseUrl: effectiveBase,
    close: async () => {
      if (closed) return;
      closed = true;
      await unlink(connectionPath).catch(() => undefined);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
