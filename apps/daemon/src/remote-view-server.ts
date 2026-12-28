// Remote-view HTTP + WebSocket route. Loopback-only by default with the same loopback/Host/
// cross-site guard as the daemon's other local pages. Tokens never travel in URLs, fragments,
// or logs: the page shell sets an opaque anti-CSRF request id; an explicit POST with the bearer
// token in the Authorization header plus the CSRF header creates a session and a short-lived
// single-use ticket; a second explicit POST exchanges that ticket for an HttpOnly SameSite
// session cookie; the WebSocket authenticates only from that cookie. The preview GET never
// consumes a request id or ticket. Logout/revoke closes live sockets immediately.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { loopbackHosts, loopbackRefusal } from "./loopback-guard.js";
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import type { HandoffCdpChannel, ResolvedHandoffTab } from "./tab-handoff.js";
import type { HandoffPauseGate } from "./tab-handoff-state.js";
import { resolveRemoteViewConfig, type RemoteViewConfig } from "./remote-view-config.js";
import {
  RemoteViewTicketStore,
  hasRemoteViewScope,
  parseBearerHeader,
  redactSecrets,
  type RemoteViewPrincipal,
} from "./remote-view-auth.js";
import { RemoteViewHub } from "./remote-view-hub.js";
import { RemoteViewError, type RemoteViewTab } from "./remote-view-types.js";
import { RemoteViewLeaseStore } from "./remote-view-lease.js";
import { remoteViewHtml } from "./remote-view-html.js";
import {
  createRemoteViewRequestRoute,
  type RemoteViewRequestRoute,
} from "./remote-view-preview-server.js";
import { loadRemoteSessionSecret, verifyViewerSessionToken } from "./remote-session-token.js";
import { RemoteViewStore } from "./remote-view-store.js";
import { hostIdentity } from "./host-identity.js";

export interface RemoteViewRouteOptions {
  cdp: HandoffCdpChannel;
  /** Owning host name; requests bound to another host fail closed. */
  hostName?: string;
  resolveTarget(tabId: number, browser?: string): Promise<ResolvedHandoffTab>;
  listTabs(browser?: string): RemoteViewTab[];
  gate: HandoffPauseGate;
  config?: RemoteViewConfig;
  env?: NodeJS.ProcessEnv;
  /** Directory for the durable human-lease file (remote-view-leases.json, mode 0600). */
  directory?: string;
  leaseStore?: RemoteViewLeaseStore;
  drain?: (targetKey: string, timeoutMs: number) => Promise<void>;
  observe?: import("./remote-view-types.js").RemoteViewHubDeps["observe"];
  onAuthHandback?: import("./remote-view-types.js").RemoteViewHubDeps["onAuthHandback"];
  now?: () => number;
  log?: (line: string) => void;
  /** Listener port when mounting on an existing server (Host guard). */
  port?: number;
  /** Optional bind override for the standalone server (loopback/private only). */
  bind?: string;
}

export interface RemoteViewRoute {
  hub: RemoteViewHub;
  config: RemoteViewConfig;
  tickets: RemoteViewTicketStore;
  handleHttp(req: IncomingMessage, res: ServerResponse): boolean;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  setPort(port: number): void;
  /** Terminate live viewer sockets after sleep/network reset; they reconnect with their cookie. */
  resetConnections(): number;
  close(): Promise<void>;
}

export interface RemoteViewServer extends RemoteViewRoute {
  url: string;
  origin: string;
  port: number;
  bearerTokens: string[];
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TAB_ID = 2_147_483_647;
const CSRF_COOKIE = "graft_rv_csrf";
const SESSION_COOKIE = "graft_rv_session";
const SESSION_PATH = "/remote-view";
const CSRF_HEADER = "x-graft-csrf";

function resolveConfig(options: RemoteViewRouteOptions): RemoteViewConfig {
  const base = options.config ?? resolveRemoteViewConfig(options.env ?? process.env).config;
  if (options.port === undefined && options.bind === undefined) return base;
  return {
    ...base,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.bind !== undefined ? { bind: validateHandoffBind(options.bind) } : {}),
  };
}

function hostName(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function hostsFor(bind: HandoffBind, port: number, allowedHosts: readonly string[]): Set<string> {
  const hosts = new Set<string>(allowedHosts.map((host) => host.toLowerCase()));
  if (bind.listen === "127.0.0.1" || bind.listen === "::1") {
    for (const host of loopbackHosts(port)) hosts.add(host);
  } else {
    hosts.add(`${hostName(bind.listen)}:${port}`.toLowerCase());
  }
  return hosts;
}

function originAllowed(req: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const allowed = new Set(allowedOrigins.map((item) => item.replace(/\/$/, "").toLowerCase()));
    if (allowed.has(parsed.origin.toLowerCase())) return true;
    const host = String(req.headers.host ?? "").toLowerCase();
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, html: string, csrf: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "set-cookie": `${CSRF_COOKIE}=${csrf}; Path=${SESSION_PATH}; SameSite=Strict; HttpOnly; Max-Age=3600`,
    "content-security-policy":
      "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  res.end(html);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RemoteViewError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!size) return resolve({});
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (value && typeof value === "object" && !Array.isArray(value))
          return resolve(value as Record<string, unknown>);
      } catch {
        // Reported below without echoing the body.
      }
      reject(new RemoteViewError(400, "invalid JSON body"));
    });
    req.on("error", () => reject(new RemoteViewError(400, "invalid request body")));
  });
}

function parseCookies(header: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(header) ? header.join("; ") : (header ?? "");
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function hasQueryToken(url: URL): boolean {
  return url.searchParams.has("token") || url.searchParams.has("t");
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=${SESSION_PATH}; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, maxAgeSeconds)}`;
}

function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=${SESSION_PATH}; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function refuseSocket(socket: Duplex, status: number, message: string): void {
  const reason =
    status === 400
      ? "Bad Request"
      : status === 403
        ? "Forbidden"
        : status === 404
          ? "Not Found"
          : status === 409
            ? "Conflict"
            : status === 421
              ? "Misdirected"
              : "Unauthorized";
  const body = JSON.stringify({ error: message });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

function parseCreateBody(body: Record<string, unknown>): { tabId?: number; browser?: string } {
  let tabId: number | undefined;
  if (body.tabId !== undefined) {
    if (
      typeof body.tabId !== "number" ||
      !Number.isSafeInteger(body.tabId) ||
      body.tabId < 0 ||
      body.tabId > MAX_TAB_ID
    )
      throw new RemoteViewError(400, "invalid tab id");
    tabId = body.tabId;
  }
  let browser: string | undefined;
  if (body.browser !== undefined) {
    if (typeof body.browser !== "string" || !body.browser || body.browser.length > 200)
      throw new RemoteViewError(400, "invalid browser");
    browser = body.browser;
  }
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(browser ? { browser } : {}),
  };
}

function createHubFor(
  options: RemoteViewRouteOptions,
  config: RemoteViewConfig,
  leaseStore: RemoteViewLeaseStore,
  hostName: string,
): RemoteViewHub {
  const optional = {
    ...(options.drain ? { drain: options.drain } : {}),
    ...(options.observe ? { observe: options.observe } : {}),
    ...(options.onAuthHandback ? { onAuthHandback: options.onAuthHandback } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
  return new RemoteViewHub({
    cdp: options.cdp,
    hostName,
    resolveTarget: options.resolveTarget,
    listTabs: options.listTabs,
    gate: options.gate,
    config,
    leaseStore,
    ...optional,
  });
}

class RemoteViewRouter implements RemoteViewRoute {
  readonly hub: RemoteViewHub;
  readonly tickets: RemoteViewTicketStore;
  readonly config: RemoteViewConfig;
  private readonly clock: () => number;
  private readonly wss: WebSocketServer;
  private readonly log: ((line: string) => void) | undefined;
  private readonly requestRoute: RemoteViewRequestRoute | undefined;
  private readonly requestStore: RemoteViewStore | undefined;
  private hosts: Set<string>;

  constructor(
    private readonly options: RemoteViewRouteOptions,
    config: RemoteViewConfig,
  ) {
    this.config = config;
    const leaseStore =
      options.leaseStore ??
      new RemoteViewLeaseStore(
        options.directory ? join(options.directory, "remote-view-leases.json") : undefined,
      );
    const hostName = options.hostName ?? hostIdentity(options.env ?? process.env);
    this.hub = createHubFor(options, config, leaseStore, hostName);
    this.tickets = new RemoteViewTicketStore(options.now);
    this.clock = options.now ?? (() => Date.now());
    this.wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes });
    this.log = options.log;
    this.requestStore = options.directory
      ? new RemoteViewStore(options.directory, () => this.clock())
      : undefined;
    this.requestRoute = options.directory
      ? createRemoteViewRequestRoute({
          directory: options.directory,
          ...(options.env ? { env: options.env } : {}),
          now: () => new Date(this.clock()),
          interactive: {
            openRequest: (record) => this.hub.openRequestSession(record),
          },
        })
      : undefined;
    this.hosts = hostsFor(config.bind, config.port, config.allowedHosts);
  }

  handleHttp(req: IncomingMessage, res: ServerResponse): boolean {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return true;
    }
    if (!url.pathname.startsWith("/remote-view")) return false;
    if (url.pathname.startsWith("/remote-view/requests/") && this.requestRoute) {
      void this.requestRoute.handle(req, res);
      return true;
    }
    void this.route(req, res, url).catch(() => {
      this.safeLog("remote-view: request failed");
      sendJson(res, 500, { error: "internal error" });
    });
    return true;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      refuseSocket(socket, 400, "bad request");
      return true;
    }
    if (url.pathname !== "/remote-view/ws") return false;
    if (!this.upgradeAllowed(req, url, socket)) return true;
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? "";
    const verified = token ? this.hub.verifySessionToken(token) : undefined;
    if (!verified) return (refuseSocket(socket, 401, "unauthorized"), true);
    const sessionId = verified.session.sessionId;
    if (this.hub.hasOpenViewer(sessionId))
      return (refuseSocket(socket, 409, "session already connected"), true);
    this.wss.handleUpgrade(req, socket, head, (ws) => this.acceptSocket(ws, sessionId, token));
    return true;
  }

  setPort(port: number): void {
    this.hosts = hostsFor(this.config.bind, port, this.config.allowedHosts);
    this.requestRoute?.setPort(port, this.config.bind.listen);
  }

  resetConnections(): number {
    let closed = 0;
    for (const client of [...this.wss.clients]) {
      if (client.readyState === WebSocket.CLOSED || client.readyState === WebSocket.CLOSING)
        continue;
      client.terminate();
      closed += 1;
    }
    return closed;
  }

  async close(): Promise<void> {
    this.hub.close();
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (hasQueryToken(url)) return sendJson(res, 400, { error: "tokens in URLs are not accepted" });
    if (url.pathname === "/remote-view" || url.pathname === "/remote-view/")
      return this.page(req, res);
    const refused = loopbackRefusal(req, this.hosts);
    if (refused) return sendJson(res, refused.status, { error: refused.error });
    if (!originAllowed(req, this.config.allowedOrigins))
      return sendJson(res, 403, { error: "origin not allowed" });
    const handler = this.apiRoute(url.pathname);
    if (handler) return handler(req, res);
    if (url.pathname === "/remote-view/ws")
      return sendJson(res, 426, { error: "upgrade required" });
    return sendJson(res, 404, { error: "not found" });
  }

  private apiRoute(
    path: string,
  ): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined {
    if (path === "/remote-view/api/preview") return (req, res) => this.preview(req, res);
    if (path === "/remote-view/api/session") return (req, res) => this.createSession(req, res);
    if (path === "/remote-view/api/exchange") return (req, res) => this.exchange(req, res);
    if (path === "/remote-view/api/state") return (req, res) => this.state(req, res);
    if (path === "/remote-view/api/revoke" || path === "/remote-view/api/logout")
      return (req, res) => this.revoke(req, res);
    return undefined;
  }

  private page(req: IncomingMessage, res: ServerResponse): void {
    const refused = loopbackRefusal(req, this.hosts, { allowCrossSiteNavigation: true });
    if (refused) return sendJson(res, refused.status, { error: refused.error });
    if (!originAllowed(req, this.config.allowedOrigins))
      return sendJson(res, 403, { error: "origin not allowed" });
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    const csrf = randomBytes(18).toString("base64url");
    sendHtml(res, remoteViewHtml(csrf), csrf);
  }

  private csrfValid(req: IncomingMessage): boolean {
    const cookie = parseCookies(req.headers.cookie)[CSRF_COOKIE] ?? "";
    const header = req.headers[CSRF_HEADER];
    const value = Array.isArray(header) ? header[0] : (header ?? "");
    return Boolean(cookie && value && safeEqualText(cookie, value));
  }

  private bearerPrincipal(
    req: IncomingMessage,
    res: ServerResponse,
  ): RemoteViewPrincipal | undefined {
    const principal = this.hub.authenticateBearer(parseBearerHeader(req.headers.authorization));
    if (!principal) {
      sendJson(res, 401, { error: "unauthorized" });
      return undefined;
    }
    if (!hasRemoteViewScope(principal, "view")) {
      sendJson(res, 403, { error: "view scope required" });
      return undefined;
    }
    return principal;
  }

  private async preview(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    // Preview never creates a session, issues or consumes a ticket, or rotates the CSRF id.
    const principal = this.bearerPrincipal(req, res);
    if (!principal) return;
    sendJson(res, 200, {
      preview: true,
      tabs: this.hub.listTabsForPrincipal(principal),
      idleTimeoutMs: this.config.idleTimeoutMs,
      epoch: this.hub.epoch,
    });
  }

  private async createSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    if (!this.csrfValid(req)) return sendJson(res, 403, { error: "csrf check failed" });
    const bearer = parseBearerHeader(req.headers.authorization);
    if (bearer.startsWith("v1.") || bearer.startsWith("rv1.")) {
      return this.createSessionFromToken(req, res, bearer);
    }
    const principal = this.bearerPrincipal(req, res);
    if (!principal) return;
    try {
      const input = parseCreateBody(await readJsonBody(req));
      this.tickets.sweep();
      const created = await this.hub.createSession({ principal, ...input });
      this.sendCreated(res, created);
    } catch (error) {
      this.respondError(res, error);
    }
  }

  private sendCreated(
    res: ServerResponse,
    created: {
      sessionId: string;
      token: string;
      expiresAt: number;
      idleTimeoutMs: number;
      tabId: number;
      tabs: RemoteViewTab[];
      mode: "agent" | "user";
      epoch: string;
      targetGen: number;
      viewportGen: number;
      leaseHeld: boolean;
    },
  ): void {
    const ticket = this.tickets.issue(created.sessionId, created.token, this.config.ticketTtlMs);
    sendJson(res, 200, {
      ticket: ticket.ticket,
      ticketExpiresAt: ticket.expiresAt,
      sessionId: created.sessionId,
      expiresAt: created.expiresAt,
      idleTimeoutMs: created.idleTimeoutMs,
      tabId: created.tabId,
      tabs: created.tabs,
      mode: created.mode,
      epoch: created.epoch,
      targetGen: created.targetGen,
      viewportGen: created.viewportGen,
      leaseHeld: created.leaseHeld,
    });
  }

  /** Bridges the two viewer token schemes: v1 one-tap preview exchange and rv1 session tokens. */
  private async createSessionFromToken(
    req: IncomingMessage,
    res: ServerResponse,
    bearer: string,
  ): Promise<void> {
    try {
      const input = parseCreateBody(await readJsonBody(req));
      if (bearer.startsWith("rv1.")) return this.reuseRv1Session(res, bearer);
      return await this.openV1PreviewRequest(res, bearer, input);
    } catch (error) {
      this.respondError(res, error);
    }
  }

  private reuseRv1Session(res: ServerResponse, bearer: string): void {
    const verified = this.hub.verifySessionToken(bearer);
    const state = verified ? this.hub.stateForSession(verified.session.sessionId) : undefined;
    if (!verified || !state) return sendJson(res, 401, { error: "unauthorized" });
    this.tickets.sweep();
    this.sendCreated(res, {
      sessionId: verified.session.sessionId,
      token: bearer,
      expiresAt: verified.session.expiresAt,
      idleTimeoutMs: this.config.idleTimeoutMs,
      tabId: state.tabId,
      tabs: state.tabs,
      mode: state.mode,
      epoch: state.epoch,
      targetGen: state.targetGen,
      viewportGen: state.viewportGen,
      leaseHeld: state.paused,
    });
  }

  private async openV1PreviewRequest(
    res: ServerResponse,
    bearer: string,
    input: { tabId?: number; browser?: string },
  ): Promise<void> {
    const directory = this.options.directory;
    if (!directory || !this.requestStore) return sendJson(res, 401, { error: "unauthorized" });
    const secret = await loadRemoteSessionSecret(directory, this.options.env);
    let payload;
    try {
      payload = verifyViewerSessionToken(bearer, secret, new Date(this.clock()));
    } catch {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    const record = await this.requestStore
      .lookup(payload.sub, new Date(this.clock()))
      .catch(() => undefined);
    if (!record || record.status !== "opened") return sendJson(res, 401, { error: "unauthorized" });
    if (input.browser && input.browser !== record.profile)
      return sendJson(res, 403, { error: "profile mismatch for this request" });
    if (input.tabId !== undefined && input.tabId !== record.tabId)
      return sendJson(res, 403, { error: "tab mismatch for this request" });
    this.tickets.sweep();
    this.sendCreated(res, await this.hub.openRequestSession(record));
  }

  private async exchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    if (!this.csrfValid(req)) return sendJson(res, 403, { error: "csrf check failed" });
    try {
      const body = await readJsonBody(req);
      const ticket = typeof body.ticket === "string" ? body.ticket : "";
      const record = this.tickets.consume(ticket);
      if (!record) return sendJson(res, 401, { error: "invalid or expired ticket" });
      const verified = this.hub.verifySessionToken(record.token);
      if (!verified || verified.session.sessionId !== record.sessionId) {
        this.hub.revokeSession(record.sessionId);
        return sendJson(res, 401, { error: "unauthorized" });
      }
      const remainingSeconds = Math.max(
        1,
        Math.ceil((verified.session.expiresAt - this.clock()) / 1000),
      );
      res.setHeader("set-cookie", sessionCookie(record.token, remainingSeconds));
      sendJson(res, 200, {
        ok: true,
        sessionId: record.sessionId,
        state: this.hub.stateForSession(record.sessionId),
      });
    } catch (error) {
      this.respondError(res, error);
    }
  }

  private async state(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    const cookieToken = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? "";
    const header = parseBearerHeader(req.headers.authorization);
    const token = cookieToken || header;
    const verified = token ? this.hub.verifySessionToken(token) : undefined;
    if (verified) return this.sessionState(res, verified.session.sessionId);
    if (!header) return sendJson(res, 401, { error: "unauthorized" });
    const principal = this.hub.authenticateBearer(header);
    if (!principal) return sendJson(res, 401, { error: "unauthorized" });
    if (!hasRemoteViewScope(principal, "view"))
      return sendJson(res, 403, { error: "view scope required" });
    sendJson(res, 200, {
      authenticated: true,
      tabs: this.hub.listTabsForPrincipal(principal),
      idleTimeoutMs: this.config.idleTimeoutMs,
      epoch: this.hub.epoch,
    });
  }

  private sessionState(res: ServerResponse, sessionId: string): void {
    this.hub.touch(sessionId);
    const message = this.hub.stateForSession(sessionId);
    if (!message) return sendJson(res, 401, { error: "unauthorized" });
    sendJson(res, 200, { authenticated: true, ...message });
  }

  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
    if (!this.csrfValid(req)) return sendJson(res, 403, { error: "csrf check failed" });
    const cookieToken = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? "";
    const token = cookieToken || parseBearerHeader(req.headers.authorization);
    const verified = token ? this.hub.verifySessionToken(token) : undefined;
    if (!verified) return sendJson(res, 401, { error: "unauthorized" });
    this.hub.revokeSession(verified.session.sessionId);
    this.tickets.revokeSession(verified.session.sessionId);
    res.setHeader("set-cookie", clearSessionCookie());
    sendJson(res, 200, { ok: true });
  }

  private upgradeAllowed(req: IncomingMessage, url: URL, socket: Duplex): boolean {
    if (hasQueryToken(url))
      return (refuseSocket(socket, 400, "tokens in URLs are not accepted"), false);
    const refused = loopbackRefusal(req, this.hosts);
    if (refused) return (refuseSocket(socket, refused.status, refused.error), false);
    if (!originAllowed(req, this.config.allowedOrigins))
      return (refuseSocket(socket, 403, "origin not allowed"), false);
    return true;
  }

  private acceptSocket(ws: WebSocket, sessionId: string, token: string): void {
    const viewer = {
      send: (text: string): boolean => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        try {
          ws.send(text);
          return true;
        } catch {
          return false;
        }
      },
      close: (code: number, reason: string): void => {
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
        } catch {
          // Already closed.
        }
      },
      bufferedAmount: (): number => ws.bufferedAmount,
      isOpen: (): boolean => ws.readyState === WebSocket.OPEN,
    };
    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      const text = Buffer.isBuffer(data)
        ? Buffer.from(data).toString("utf8")
        : Array.isArray(data)
          ? Buffer.concat(data).toString("utf8")
          : Buffer.from(data).toString("utf8");
      this.hub.handleViewerMessage(sessionId, text, viewer);
    });
    ws.on("close", () => this.hub.viewerDisconnected(sessionId, viewer));
    ws.on("error", () => undefined);
    void this.hub.attachViewer(sessionId, token, viewer).catch(() => {
      try {
        ws.close(1008, "unavailable");
      } catch {
        // Already closed.
      }
    });
  }

  private respondError(res: ServerResponse, error: unknown): void {
    if (error instanceof RemoteViewError)
      return sendJson(res, error.status, { error: error.message });
    throw error;
  }

  private safeLog(line: string): void {
    this.log?.(redactSecrets(line, this.hub.bearerAuth.secretValues));
  }
}

export function createRemoteViewRoute(options: RemoteViewRouteOptions): RemoteViewRoute {
  const config = resolveConfig(options);
  return new RemoteViewRouter(options, config);
}

export async function startRemoteViewServer(
  options: RemoteViewRouteOptions,
): Promise<RemoteViewServer> {
  const route = createRemoteViewRoute(options);
  const http = createServer((req, res) => {
    if (!route.handleHttp(req, res)) sendJson(res, 404, { error: "not found" });
  });
  http.on("upgrade", (req, socket, head) => {
    if (!route.handleUpgrade(req, socket, head)) refuseSocket(socket, 404, "not found");
  });
  const bind = route.config.bind;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(route.config.port, bind.listen, () => resolve());
  });
  const port = (http.address() as AddressInfo).port;
  route.setPort(port);
  const display = hostName(bind.display);
  const origin = `http://${display}:${port}`;
  return {
    ...route,
    url: `${origin}/remote-view`,
    origin,
    port,
    bearerTokens: route.config.bearerTokens.map((entry) => entry.token),
    resetConnections: (): number => {
      const closed = route.resetConnections();
      http.closeIdleConnections?.();
      return closed;
    },
    close: async (): Promise<void> => {
      await route.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections?.();
      });
    },
  };
}
