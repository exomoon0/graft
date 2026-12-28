// One-use tab relay links and cookie reconnects. A connected human keeps the exact tab lease
// through link expiry and daemon restart; only verified explicit handback releases it.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserTargetKey } from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { targetIdentity } from "./browser-control-values.js";
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import { spawnHandoffTunnel } from "./tab-handoff-tunnel.js";
import { TabRelayLeases } from "./tab-handoff-lease.js";
import { tabHandoffHtml } from "./tab-handoff-html.js";
import { pageTargetFor, type HandoffPageTarget } from "./tab-handoff-page.js";
import { observeExactDocument } from "./site-account-observer.js";
import {
  handoffActionFromPath,
  handoffTokenFromPath,
  hostMatchesPublicBase,
  parseHandoffPublicUrl,
  type HandoffPublicBase,
} from "./handoff-public-url.js";
import {
  handoffViewerCookiePath,
  handoffViewerCookies,
  handoffViewerSetCookie,
  safeEqualCookie,
} from "./handoff-cookies.js";
import {
  cssViewportByMetrics,
  frameGeometry,
  isHandbackMessage,
  mapViewerInput,
} from "./tab-handoff-input.js";
import {
  HandoffPauseGate,
  HandoffTokenStore,
  type HandoffGateState,
  type HandoffTicket,
} from "./tab-handoff-state.js";
import {
  clampReconnectGraceSeconds,
  clampTtl,
  positiveNumber,
  resolveReconnectGraceMs,
} from "./tab-handoff-config.js";
import {
  refuseSocket,
  secureHandoffRequest,
  sendJson,
  sendStatusPage,
} from "./tab-handoff-http.js";
import { handleOf, requestedBind, serverBase } from "./tab-handoff-handle.js";
import type { HandoffHandle } from "./tab-handoff-handle.js";
import type { HandoffSummary, RelayServer, Session, TabHandoffDeps } from "./tab-handoff-types.js";
import { defaultTailnetBind } from "./tailnet-bind.js";
import { createUnifiedRelay } from "./tab-handoff-unified.js";
export type { HandoffHandle } from "./tab-handoff-handle.js";
export type {
  HandoffCdpChannel,
  HandoffSummary,
  ResolvedHandoffTab,
  TabHandoffDeps,
  TunnelSpawner,
} from "./tab-handoff-types.js";
export {
  HANDOFF_DEFAULT_RECONNECT_GRACE_MS,
  HANDOFF_DEFAULT_TTL_MS,
  HANDOFF_MAX_RECONNECT_GRACE_MS,
  HANDOFF_MAX_TTL_MS,
  HANDOFF_MIN_TTL_MS,
} from "./tab-handoff-config.js";
export { handleCoreHandoff, tabHandoffCall } from "./tab-handoff-core.js";

export {
  HandoffPauseGate,
  HandoffTokenStore,
  type HandoffGateState,
  type HandoffTicket,
  validateHandoffBind,
  type HandoffBind,
};

const HANDOFF_MAX_SESSIONS = 8;
const SWEEP_MS = 5_000;

export class TabHandoffHub {
  readonly gate = new HandoffPauseGate();
  private readonly tokens: HandoffTokenStore;
  private readonly leases: TabRelayLeases;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();
  private server: RelayServer | undefined;
  private serverClose: Promise<void> | undefined;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;
  private publicUrl: HandoffPublicBase | undefined;
  private readonly knownPublicBases = new Map<string, HandoffPublicBase>();
  private readonly publicPrefixes = new Set<string>();
  private readonly reconnectGraceMs: number;
  private defaultBind: string | undefined;
  private unified: import("./tab-handoff-unified.js").UnifiedHandoffRelay | undefined;

  constructor(private readonly deps: TabHandoffDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.tokens = new HandoffTokenStore(this.now);
    this.leases = new TabRelayLeases(
      this.gate,
      (tabId, browser) => this.deps.resolveTarget(tabId, browser),
      (target) =>
        observeExactDocument(target.tabId, (method, params) =>
          this.deps.cdp.command(target, method, params),
        ).catch(() => undefined),
    );
    if (deps.dataDirectory) this.leases.persistAt(deps.dataDirectory);
    const env = deps.env ?? process.env;
    const configured = deps.publicUrl ?? env.GRAFT_HANDOFF_PUBLIC_URL ?? env.GRAFT_PUBLIC_URL;
    this.setPublicUrl(configured);
    this.reconnectGraceMs = resolveReconnectGraceMs(deps.reconnectGraceMs, env);
    this.defaultBind = deps.defaultBind ?? defaultTailnetBind(env);
    this.unsubscribe = deps.cdp.onEvent((clientId, tabId, method, params, sessionId) =>
      this.frame(clientId, tabId, method, params, sessionId),
    );
  }

  /** Wires the daemon's unified auth hand-off service to this relay's server. */
  setUnifiedHandler(
    handler: import("./tab-handoff-unified.js").UnifiedHandoffBridge | undefined,
  ): void {
    if (!handler) {
      this.unified = undefined;
      return;
    }
    this.unified = createUnifiedRelay(handler, this.unifiedHost());
  }
  setDefaultBind(bind: string | undefined): void {
    this.defaultBind = bind;
  }
  private unifiedHost(): import("./tab-handoff-unified.js").UnifiedRelayHost {
    return {
      now: () => this.now(),
      tokens: this.tokens,
      defaultBind: () => this.defaultBind,
      publicUrl: () => this.publicUrl,
      rememberPublicBase: (base) => this.rememberPublicBase(base),
      ensureServer: async (listen) => {
        const server = await this.ensureServer(listen);
        return { bind: server.bind, port: server.port };
      },
      hostAllowed: (req) => this.hostAllowed(req),
      prefixes: () => [...this.publicPrefixes],
      reconnectGraceMs: () => this.reconnectGraceMs,
    };
  }
  async startAuth(
    options: import("./tab-handoff-unified.js").UnifiedAuthStart,
  ): Promise<Record<string, unknown>> {
    if (!this.unified) throw new Error("UNSUPPORTED: unified auth hand-off is not running");
    return this.unified.start(options);
  }
  async start(options: {
    tabId: number;
    browser?: string;
    ttlSeconds?: number;
    bind?: string;
    tunnel?: boolean;
    publicUrl?: string;
    reconnectGraceSeconds?: number;
    /** The waiting auth request this fallback view belongs to (binds the lease). */
    request?: import("./tab-handoff-types.js").HandoffRequestBinding;
  }): Promise<HandoffHandle> {
    const resolved = await this.deps.resolveTarget(options.tabId, options.browser);
    const key = targetIdentity(resolved.target);
    this.checkStart(resolved.target, key);
    const bind = requestedBind(options.bind ?? this.defaultBind);
    const server = await this.ensureServer(bind.listen);
    const ttlMs = clampTtl(options.ttlSeconds);
    const publicUrl = options.publicUrl ? parseHandoffPublicUrl(options.publicUrl) : this.publicUrl;
    this.rememberPublicBase(publicUrl);
    const reconnectGraceMs =
      options.reconnectGraceSeconds !== undefined
        ? clampReconnectGraceSeconds(options.reconnectGraceSeconds)
        : this.reconnectGraceMs;
    const id = this.claimViewer(resolved.target, key);
    const ticket = this.tokens.issue(id, key, ttlMs);
    const session: Session = {
      id,
      target: resolved.target,
      chatId: resolved.chatId,
      title: resolved.title ?? "",
      ...(resolved.url ? { sourceUrl: resolved.url } : {}),
      ...(options.request ? { request: options.request } : {}),
      ticket,
      startedAt: this.now(),
      bind: bind.display,
      viewer: null,
      viewerCookie: randomBytes(32).toString("base64url"),
      reconnectGraceMs,
      graceTimer: undefined,
      graceUntil: undefined,
      ...(publicUrl ? { publicUrl: publicUrl.url } : {}),
      viewport: { width: 1280, height: 720 },
      casting: false,
      ended: false,
    };
    this.sessions.set(id, session);
    this.deps.cdp.bind(resolved.target);
    this.ensureSweeper();
    const loopbackUrl = `${serverBase(server, bind.display)}/handoff/${ticket.token}`;
    if (options.tunnel) await this.openTunnel(session, loopbackUrl);
    return handleOf({ ...session, tabId: session.target.tabId }, loopbackUrl);
  }
  private checkStart(target: BrowserTargetKey, key: string): void {
    this.sweep();
    const prior = [...this.sessions.values()].find(
      (session) => targetIdentity(session.target) === key,
    );
    if (prior && !prior.viewer && this.leases.requestFor(prior.target) === prior.id)
      this.teardown(prior);
    if (this.sessions.size >= HANDOFF_MAX_SESSIONS)
      throw new Error(`HANDOFF_LIMIT: ${HANDOFF_MAX_SESSIONS} hand-offs are open; stop one first`);
    if (!this.deps.cdp.connected(target))
      throw new Error("BROWSER_OFFLINE: the tab's browser is not connected");
  }
  private claimViewer(target: BrowserTargetKey, key: string): string {
    const held = this.leases.requestFor(target);
    if (
      [...this.sessions.values()].some((session) => targetIdentity(session.target) === key) ||
      (!held && !this.gate.begin(key))
    )
      throw new Error("HANDOFF_ACTIVE: the tab already has a viewer or takeover");
    const id = held ?? randomUUID().slice(0, 8);
    if (!this.leases.reserve(id, target)) {
      if (!held) this.gate.resume(key);
      throw new Error("HANDOFF_ACTIVE: the tab already has an active remote viewer");
    }
    return id;
  }
  list(): HandoffSummary[] {
    return [
      ...[...this.sessions.values()].map((session) => ({
        id: session.id,
        tabId: session.target.tabId,
        title: session.title,
        url: this.sessionUrl(session),
        state: this.gate.state(targetIdentity(session.target)),
        viewerConnected: session.viewer !== null,
        startedAt: session.startedAt,
        expiresAt: session.ticket.expiresAt,
      })),
      ...(this.unified?.list() ?? []),
    ];
  }

  stop(id: string): boolean {
    const session = this.sessions.get(id);
    if (session) {
      this.teardown(session);
      return true;
    }
    return this.unified?.stop(id) ?? false;
  }

  browserDisconnected(clientInstanceId: string): void {
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId) continue;
      session.casting = false;
      this.gate.browserDisconnected(targetIdentity(session.target));
      this.send(session, { type: "state", state: "browser-disconnected" });
    }
  }

  browserReconnected(clientInstanceId: string): void {
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId || session.ended) continue;
      const key = targetIdentity(session.target);
      this.gate.browserReconnected(key, false);
      if (!session.viewer) continue;
      this.deps.cdp.bind(session.target);
      void this.startCast(session).then(
        () => {
          this.gate.viewerConnected(key);
          this.send(session, { type: "state", state: "live" });
        },
        () => this.send(session, { type: "state", state: "browser-disconnected" }),
      );
    }
  }
  async closeAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) this.teardown(session);
    await this.unified?.closeAll();
    this.unsubscribe();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await this.closeServerIfIdle(true);
  }

  /**
   * Closes one relay server. The server slot is cleared synchronously, before the close
   * settles, and the in-flight close is recorded so a concurrent `ensureServer` can await
   * it instead of binding over a draining listener. The captured close only ever touches
   * the server it captured.
   */
  private async closeServer(server: RelayServer): Promise<void> {
    if (this.server === server) this.server = undefined;
    const closing = (async () => {
      for (const client of server.sockets.clients) client.terminate();
      await new Promise<void>((resolve) => server.sockets.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.http.close(() => resolve());
        server.http.closeAllConnections?.();
      });
    })();
    this.serverClose = closing;
    try {
      await closing;
    } finally {
      if (this.serverClose === closing) this.serverClose = undefined;
    }
  }

  /**
   * Shutdown path only: unbinds the relay even when a session is somehow left. Ending the
   * last session deliberately does NOT close the server (see `ensureServer`): the relay
   * stays bound at zero sessions so a spent link still answers cleanly (401 on upgrade,
   * 410 on the page) instead of ECONNREFUSED, and it is lazily closed + rebound only when
   * a new hand-off asks for a different address.
   */
  private async closeServerIfIdle(force = false): Promise<void> {
    if (!force && this.sessions.size > 0) return;
    const server = this.server;
    if (server) return this.closeServer(server);
    if (this.serverClose) await this.serverClose;
  }

  /** Sets or clears the public HTTPS base URL (from daemon config or a new hand-off). */
  setPublicUrl(raw: string | undefined): void {
    this.publicUrl = parseHandoffPublicUrl(raw);
    this.rememberPublicBase(this.publicUrl);
  }
  private rememberPublicBase(base: HandoffPublicBase | undefined): void {
    if (!base) return;
    this.knownPublicBases.set(base.url, base);
    if (base.pathPrefix) this.publicPrefixes.add(base.pathPrefix);
  }

  setDataDirectory(directory: string): void {
    this.dataDirectory = directory;
    this.leases.persistAt(directory);
  }
  private dataDirectory: string | undefined;
  private async openTunnel(session: Session, loopbackUrl: string): Promise<void> {
    const spawner =
      this.deps.spawnTunnel ??
      ((url: string) => spawnHandoffTunnel(url, this.dataDirectory ?? this.deps.dataDirectory));
    try {
      const tunnel = await spawner(loopbackUrl);
      if (session.ended) tunnel.stop();
      else session.tunnel = tunnel;
    } catch (error) {
      // A missing or failing tunnel binary never blocks the loopback link.
      session.tunnelError = error instanceof Error ? error.message : String(error);
    }
  }
  private sessionBase(session: Session): string | undefined {
    if (session.tunnel) return session.tunnel.publicUrl;
    if (session.publicUrl) return session.publicUrl;
    if (!this.server) return undefined;
    return serverBase(this.server, session.bind);
  }
  private sessionUrl(session: Session): string {
    const base = this.sessionBase(session);
    return base ? `${base}/handoff/${session.ticket.token}` : "";
  }
  private ensureSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  sweep(): string[] {
    const ended: string[] = [];
    for (const session of [...this.sessions.values()]) {
      const expired = this.now() >= session.ticket.expiresAt;
      const graceOver =
        session.viewer === null &&
        session.graceUntil !== undefined &&
        this.now() >= session.graceUntil;
      if (!session.ended && (expired || graceOver)) {
        this.teardown(session);
        ended.push(session.id);
      }
    }
    this.tokens.sweep();
    this.unified?.sweep(ended);
    return ended;
  }
  private async ensureServer(listen: string): Promise<RelayServer> {
    // Keep spent links actionable until a later session requests a new bind address.
    for (;;) {
      if (this.serverClose) {
        const closing = this.serverClose;
        await closing;
        if (this.serverClose === closing) this.serverClose = undefined;
        continue;
      }
      const current = this.server;
      if (!current) break;
      if (current.bind === listen) return current;
      if (this.sessions.size > 0)
        throw new Error(
          "HANDOFF_BIND_IN_USE: hand-offs are already serving on another address; stop them first",
        );
      await this.closeServer(current);
    }
    const http = createServer((req, res) => {
      void this.dispatchHttp(req, res).catch(() => {
        if (!res.headersSent)
          sendStatusPage(res, 500, "Hand-off failed", "The hand-off could not be served.");
        else res.end();
      });
    });
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    http.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, listen, () => resolve());
    });
    const port = (http.address() as AddressInfo).port;
    this.server = { http, sockets, bind: listen, port };
    return this.server;
  }
  private tokenFromRequest(req: IncomingMessage): string | undefined {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    return handoffTokenFromPath(pathname, [...this.publicPrefixes]);
  }
  private sessionByToken(token: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.ended || session.ticket.token !== token) continue;
      if (this.now() >= session.ticket.expiresAt) {
        this.teardown(session);
        return undefined;
      }
      return session;
    }
    return undefined;
  }
  private ticketUnspent(token: string): boolean {
    return this.tokens.peek(token) !== undefined;
  }
  private async dispatchHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const action = handoffActionFromPath(pathname, [...this.publicPrefixes]);
    if (req.method === "POST" && action) {
      if (!this.unified) return sendJson(res, 404, { error: "not found" });
      return this.unified.handleAction(req, res, action.token);
    }
    return this.page(req, res);
  }
  private pageTarget(req: IncomingMessage, res: ServerResponse): HandoffPageTarget | undefined {
    const token = this.tokenFromRequest(req);
    const tabSession = token ? this.sessionByToken(token) : undefined;
    const unifiedSession = !tabSession && token ? this.unified?.byToken(token) : undefined;
    return pageTargetFor({
      req,
      res,
      hostAllowed: this.hostAllowed(req),
      token,
      ...(tabSession ? { tabSession } : {}),
      ...(unifiedSession ? { unifiedSession } : {}),
      unspent: token ? this.ticketUnspent(token) : false,
    });
  }
  private page(req: IncomingMessage, res: ServerResponse): void | Promise<void> {
    const target = this.pageTarget(req, res);
    if (!target) return;
    const mode = req.headers["sec-fetch-mode"];
    const navigation = req.method === "GET" && (mode === undefined || mode === "navigate");
    if (req.headers["sec-fetch-site"] === "cross-site" && !navigation)
      return sendStatusPage(
        res,
        403,
        "Cross-site request refused",
        "Open this hand-off link as a page navigation in your browser.",
      );
    if (req.method !== "GET")
      return sendStatusPage(
        res,
        405,
        "Method not allowed",
        "Open this hand-off link in a browser tab.",
      );
    if (target.kind === "unified") {
      return this.unified?.renderPage(req, res, target.session);
    }
    const remaining = Math.max(1, Math.ceil((target.session.ticket.expiresAt - this.now()) / 1000));
    const cookiePath = this.cookiePathFor(req, target.session);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "set-cookie": handoffViewerSetCookie(
        target.session.viewerCookie,
        remaining,
        secureHandoffRequest(req, target.session.publicUrl ?? this.publicUrl?.url),
        cookiePath,
      ),
    });
    res.end(tabHandoffHtml(target.session.title));
  }
  private cookiePathFor(req: IncomingMessage, session: Session): string {
    const requestPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (session.publicUrl && requestPath.endsWith(`/handoff/${session.ticket.token}`))
      return requestPath;
    return handoffViewerCookiePath(session.ticket.token, session.publicUrl);
  }
  private refuseUpgrade(socket: Duplex, message: string): undefined {
    refuseSocket(socket, 401, message);
    return undefined;
  }
  private spendUpgrade(
    session: Session,
    token: string,
    cookies: string[],
    socket: Duplex,
  ): Session | undefined {
    if (cookies.length && !cookies.some((cookie) => safeEqualCookie(session.viewerCookie, cookie)))
      return this.refuseUpgrade(socket, "this hand-off belongs to another session");
    const ticket = this.tokens.consume(token);
    if (!ticket || ticket.sessionId !== session.id)
      return this.refuseUpgrade(socket, "this hand-off link has expired or been used");
    return session;
  }
  private upgradeSession(req: IncomingMessage, socket: Duplex): Session | undefined {
    const token = this.tokenFromRequest(req);
    const session = token ? this.sessionByToken(token) : undefined;
    if (!session || !this.server)
      return this.refuseUpgrade(socket, "this hand-off link has expired or been used");
    const cookies = handoffViewerCookies(req);
    const unspent = token ? this.ticketUnspent(token) : false;
    if (unspent) return this.spendUpgrade(session, token ?? "", cookies, socket);
    if (!cookies.some((cookie) => safeEqualCookie(session.viewerCookie, cookie)))
      return this.refuseUpgrade(socket, "this hand-off link has expired or been used");
    return session;
  }
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refused = this.refusal(req);
    if (refused) return refuseSocket(socket, refused.status, refused.error);
    const session = this.upgradeSession(req, socket);
    if (!session || !this.server) return;
    this.server.sockets.handleUpgrade(
      req,
      socket,
      head,
      (ws) => void this.connectViewer(session, ws),
    );
  }
  private async connectViewer(session: Session, ws: WebSocket): Promise<void> {
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = undefined;
    }
    session.graceUntil = undefined;
    const key = targetIdentity(session.target);
    if (
      session.ended ||
      !this.leases.acquire(
        session.id,
        {
          target: session.target,
          chatId: session.chatId,
          ...(session.sourceUrl ? { url: session.sourceUrl } : {}),
        },
        this.now(),
        session.request,
      )
    ) {
      ws.close(1011, "could not persist the human lease");
      if (!session.ended) this.teardown(session);
      return;
    }
    const previous = session.viewer;
    session.viewer = ws;
    if (previous && previous !== ws && previous.readyState === WebSocket.OPEN)
      previous.close(1000, "replaced");
    this.gate.viewerConnected(key);
    ws.on("message", (data) => this.viewerMessage(session, ws, data.toString()));
    ws.on("close", () => this.viewerClosed(session, ws));
    ws.on("error", () => undefined);
    try {
      await this.ensureCasting(session);
      this.send(session, { type: "state", state: this.gate.state(key) });
    } catch (error) {
      this.send(session, {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      this.teardown(session);
    }
  }
  private viewerClosed(session: Session, ws: WebSocket): void {
    if (session.viewer !== ws) return;
    session.viewer = null;
    if (session.ended) return;
    this.gate.viewerDisconnected(targetIdentity(session.target));
    if (session.reconnectGraceMs <= 0) {
      this.teardown(session);
      return;
    }
    session.graceUntil = this.now() + session.reconnectGraceMs;
    session.graceTimer = setTimeout(() => {
      session.graceTimer = undefined;
      if (!session.ended && session.viewer === null) this.teardown(session);
    }, session.reconnectGraceMs);
    session.graceTimer.unref?.();
  }
  private async startCast(session: Session): Promise<void> {
    await this.deps.cdp.command(session.target, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
    const cssViewport = await cssViewportByMetrics((method, params) =>
      this.deps.cdp.command(session.target, method, params),
    );
    if (cssViewport) session.cssViewport = cssViewport;
    await this.deps.cdp.command(session.target, "Page.startScreencast", {
      format: "jpeg",
      quality: 80,
      maxWidth: 1920,
      maxHeight: 1080,
      everyNthFrame: 1,
    });
    session.casting = true;
  }
  private viewerMessage(session: Session, ws: WebSocket, raw: string): void {
    if (session.ended || session.viewer !== ws || session.handbackPending) return;
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return this.send(session, { type: "error", message: "INVALID_HANDOFF_INPUT: send JSON" });
    }
    if (isHandbackMessage(candidate)) {
      session.handbackPending = true;
      void this.leases
        .handback(session.id, session.target, () => !session.ended && session.viewer === ws)
        .then((released) => {
          session.handbackPending = false;
          if (released) this.teardown(session);
          else if (!session.ended)
            this.send(session, {
              type: "error",
              message:
                "Handback was not verified. Return to the original site and try again; the tab is still held.",
            });
        });
      return;
    }
    let commands;
    try {
      commands = mapViewerInput(candidate, session.viewport);
    } catch (error) {
      return this.send(session, {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    for (const command of commands)
      this.deps.cdp.fire(session.target, command.method, command.params);
  }
  private frame(
    clientInstanceId: string,
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    if (method !== "Page.screencastFrame") return;
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId || session.target.tabId !== tabId)
        continue;
      this.forwardFrame(session, params, sessionId);
    }
  }
  private async ensureCasting(session: Session): Promise<void> {
    if (!session.casting) await this.startCast(session);
    else if (session.lastFrame) this.send(session, session.lastFrame);
  }
  private buildFrame(
    session: Session,
    params: Record<string, unknown>,
    frameSessionId: unknown,
  ): Record<string, unknown> | undefined {
    const metadata = (params.metadata ?? {}) as Record<string, unknown>;
    const width = positiveNumber(metadata.deviceWidth);
    const height = positiveNumber(metadata.deviceHeight);
    const geometry = frameGeometry(width, height, metadata.deviceScaleFactor, session.cssViewport);
    if (geometry) session.viewport = geometry;
    if (typeof params.data !== "string") return undefined;
    return {
      type: "frame",
      format: "jpeg",
      data: params.data,
      sessionId: frameSessionId,
      metadata: {
        timestamp: metadata.timestamp,
        deviceWidth: width,
        deviceHeight: height,
        ...(geometry?.deviceScaleFactor ? { deviceScaleFactor: geometry.deviceScaleFactor } : {}),
      },
    };
  }
  private forwardFrame(
    session: Session,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    if (!session.casting) return;
    const frameSessionId = params.sessionId ?? sessionId;
    const frame = this.buildFrame(session, params, frameSessionId);
    if (frame) session.lastFrame = frame;
    if (!session.viewer || session.viewer.readyState !== WebSocket.OPEN) {
      // CDP halts screencast delivery permanently if a frame is dropped without an ack.
      this.ack(session, frameSessionId);
      return;
    }
    if (session.viewer.bufferedAmount > 4 * 1024 * 1024) {
      this.ack(session, frameSessionId);
      return;
    }
    if (frame) this.send(session, frame);
    this.ack(session, frameSessionId);
  }
  private ack(session: Session, sessionId: unknown): void {
    if (sessionId === undefined || sessionId === null) return;
    this.deps.cdp.fire(session.target, "Page.screencastFrameAck", { sessionId });
  }

  /** Ends one session: revoke the ticket, close the viewer, stop the cast, resume the agent. */
  private teardown(session: Session): void {
    if (session.ended) return;
    session.ended = true;
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = undefined;
    }
    session.graceUntil = undefined;
    this.tokens.revoke(session.ticket.token);
    this.tokens.revokeTarget(targetIdentity(session.target));
    this.sessions.delete(session.id);
    this.leases.detach(session.id, session.target);
    const viewer = session.viewer;
    session.viewer = null;
    if (viewer && viewer.readyState === WebSocket.OPEN) viewer.close(1000, "handed-back");
    if (session.casting) {
      session.casting = false;
      this.deps.cdp.fire(session.target, "Page.stopScreencast", {});
      this.deps.cdp.fire(session.target, "Emulation.setFocusEmulationEnabled", { enabled: false });
    }
    this.deps.cdp.release(session.target);
    session.tunnel?.stop();
    if (this.leases.requestFor(session.target) !== session.id)
      this.gate.resume(targetIdentity(session.target));
    else this.gate.viewerDisconnected(targetIdentity(session.target));
    if (!this.sessions.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }
  private send(session: Session, body: Record<string, unknown>): void {
    if (session.viewer?.readyState === WebSocket.OPEN) session.viewer.send(JSON.stringify(body));
  }

  /** Host and cross-site checks, mirroring the daemon's loopback guard for other pages. */
  private refusal(req: IncomingMessage): { status: number; error: string } | undefined {
    if (!this.hostAllowed(req)) return { status: 421, error: "wrong host for this hand-off link" };
    if (req.headers["sec-fetch-site"] === "cross-site")
      return { status: 403, error: "cross-site request refused" };
    return undefined;
  }
  private hostAllowed(req: IncomingMessage): boolean {
    if ([...this.sessions.values()].some((session) => session.tunnel)) return true;
    const host = String(req.headers.host ?? "").toLowerCase();
    for (const base of this.knownPublicBases.values())
      if (hostMatchesPublicBase(host, base)) return true;
    if (!this.server) return false;
    const { port, bind } = this.server;
    const formatted = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
    const names = bind === "127.0.0.1" ? ["127.0.0.1", "localhost", "[::1]"] : [formatted];
    return names.some((name) => host === `${name}:${port}`.toLowerCase());
  }
}
