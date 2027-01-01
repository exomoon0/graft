// Connections loopback server: serves the production Connections page and its guarded JSON API.
// Loopback-only (127.0.0.1), Host guard, token-authenticated API, strict same-origin check on
// state/check/revoke, strict CSP, no-store, nosniff, referrer-policy: no-referrer.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { assertNoConnectionSecrets } from "@graft/protocol";
import { connectionsHtml } from "./connections-html.js";
import {
  buildConnectionsSnapshot,
  checkConnection,
  revokeConnectionAccess,
  type ConnectionsDeps,
} from "./connections-store.js";
import { HttpError, readJsonBody, sameToken, sendJson } from "./http-util.js";
import { loopbackHosts, loopbackRefusal } from "./loopback-guard.js";

export interface ConnectionsServerOptions extends ConnectionsDeps {
  port?: number;
}

export interface ConnectionsServer {
  url: string;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'";

function sendHtml(res: ServerResponse, html: string): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": CSP,
  });
  res.end(body);
}

function tokenOf(req: IncomingMessage, params: URLSearchParams): string {
  const header = req.headers["x-graft-connections-token"];
  if (typeof header === "string" && header) return header;
  return params.get("t") ?? "";
}

function originAllowed(req: IncomingMessage, hosts: Set<string>): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    const fetchSite = req.headers["sec-fetch-site"];
    return fetchSite === undefined || fetchSite === "same-origin";
  }
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && hosts.has(parsed.host.toLowerCase());
  } catch {
    return false;
  }
}

async function handleState(
  options: ConnectionsServerOptions,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const snapshot = await buildConnectionsSnapshot(options, {
    site: url.searchParams.get("site") ?? undefined,
    profile: url.searchParams.get("profile") ?? undefined,
    scopedPrincipal: url.searchParams.get("principal") ?? undefined,
  });
  assertNoConnectionSecrets(snapshot, "connections.state");
  sendJson(res, 200, snapshot);
}

async function handleCheck(
  options: ConnectionsServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const site = typeof body.site === "string" ? body.site : "";
  if (!site) throw new HttpError(400, "site is required");
  const result = await checkConnection(options, {
    site,
    profile: typeof body.profile === "string" ? body.profile : undefined,
    account: typeof body.account === "string" ? body.account : undefined,
    scopedPrincipal: typeof body.principal === "string" ? body.principal : undefined,
  });
  assertNoConnectionSecrets(result, "connections.check");
  sendJson(res, 200, result);
}

async function handleRevoke(
  options: ConnectionsServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const grantId = typeof body.grantId === "string" ? body.grantId.trim() : "";
  if (grantId) {
    const out = await revokeConnectionAccess(options.dataDirectory, { grantId });
    return sendJson(res, 200, { ok: true, ...out });
  }
  const principal = typeof body.principal === "string" ? body.principal.trim() : "";
  const site = typeof body.site === "string" ? body.site.trim() : "";
  const opRaw = typeof body.operation === "string" ? body.operation.trim() : "";
  if (!principal || !site) throw new HttpError(400, "grantId or { principal, site } is required");
  const out = await revokeConnectionAccess(options.dataDirectory, {
    principal,
    site,
    operation: opRaw || undefined,
  });
  sendJson(res, 200, { ok: true, ...out });
}

export async function startConnectionsServer(
  options: ConnectionsServerOptions,
): Promise<ConnectionsServer> {
  const token = randomBytes(24).toString("base64url");
  let hosts = new Set<string>();

  async function dispatchApi(url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" && url.pathname === "/connections/state") {
      return handleState(options, url, res);
    }
    if (req.method === "POST" && url.pathname === "/connections/check") {
      return handleCheck(options, req, res);
    }
    if (req.method === "POST" && url.pathname === "/connections/revoke") {
      return handleRevoke(options, req, res);
    }
    throw new HttpError(404, "Not found");
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isPage = req.method === "GET" && url.pathname === "/connections";
    const refused = loopbackRefusal(req, hosts, { allowCrossSiteNavigation: isPage });
    if (refused) throw new HttpError(refused.status === 421 ? 403 : refused.status, refused.error);
    if (isPage) {
      const html = connectionsHtml();
      assertNoConnectionSecrets(html, "connections.html");
      return sendHtml(res, html);
    }
    if (!sameToken(tokenOf(req, url.searchParams), token)) {
      throw new HttpError(401, "Missing or wrong token");
    }
    if (!originAllowed(req, hosts)) throw new HttpError(403, "Origin not allowed");
    await dispatchApi(url, req, res);
  }

  const server = createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { error: error.message });
      }
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    });
  });

  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      hosts = loopbackHosts((server.address() as AddressInfo).port);
      resolveReady();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/connections#token=${token}`,
    origin,
    port,
    token,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
    },
  };
}
