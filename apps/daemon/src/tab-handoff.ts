// One-use tab relay links and cookie reconnects. A connected human keeps the exact tab lease
// through link expiry and daemon restart; only verified explicit handback releases it.
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { BrowserTargetKey } from "@graft/protocol";
import { WebSocket } from "ws";
import { targetIdentity } from "./browser-control-values.js";
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import { TabRelayLeases } from "./tab-handoff-lease.js";
import { pageTargetFor, type HandoffPageTarget } from "./tab-handoff-page.js";
import { observeExactDocument } from "./site-account-observer.js";
import {
  handoffActionFromPath,
  handoffRevokeFromPath,
  handoffTokenFromPath,
  parseHandoffPublicUrl,
  type HandoffPublicBase,
} from "./handoff-public-url.js";
import {
  isCancelMessage,
  isDoneMessage,
  isRevokeMessage,
  probeFocusTargetCdp,
  type HandoffFocusSpec,
  type HandoffOutcome,
  type HandoffOutcomeReason,
} from "./handoff-focus.js";
import { createHandoffHookDispatcher, type HandoffHookDispatcher } from "./handoff-hook.js";
import { HandoffOutcomeBook } from "./tab-handoff-outcomes.js";
import {
  closeRelayServer,
  focusMessageOf,
  forwardScreencastFrame,
  handleRevokeHttp,
  hookEventForReason,
  isHostAllowed,
  listenRelayServer,
  notifyBrowserDisconnected,
  notifyBrowserReconnected,
  openHandoffTunnel,
  renderTabHandoffPage,
  summaryOfSession,
} from "./tab-handoff-helpers.js";
import { handoffViewerCookies, safeEqualCookie } from "./handoff-cookies.js";
import { cssViewportByMetrics, isHandbackMessage, mapViewerInput } from "./tab-handoff-input.js";
import {
  HandoffPauseGate,
  HandoffTokenStore,
  type HandoffGateState,
  type HandoffTicket,
} from "./tab-handoff-state.js";
import {
  clampReconnectGraceSeconds,
  clampTtl,
  resolveReconnectGraceMs,
} from "./tab-handoff-config.js";
import { refuseSocket, sendJson, sendStatusPage } from "./tab-handoff-http.js";
import { handleOf, requestedBind, serverBase, type HandoffHandle } from "./tab-handoff-handle.js";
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
  private readonly outcomes: HandoffOutcomeBook;
  private readonly hook: HandoffHookDispatcher;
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
    this.outcomes = new HandoffOutcomeBook(this.now);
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
    this.hook = deps.hook ?? createHandoffHookDispatcher(env);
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
    focus?: HandoffFocusSpec;
    ownerId?: string;
  }): Promise<HandoffHandle> {
    const resolved = await this.deps.resolveTarget(options.tabId, options.browser);
    const key = targetIdentity(resolved.target);
    this.checkStart(resolved.target, key, options.ownerId);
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
      ...(options.ownerId ? { ownerId: options.ownerId } : {}),
      target: resolved.target,
      chatId: resolved.chatId,
      title: resolved.title ?? "",
      ...(resolved.url ? { sourceUrl: resolved.url } : {}),
      ...(options.request ? { request: options.request } : {}),
      ...(options.focus ? { focus: options.focus } : {}),
      revision: 1,
      lastClientSeq: 0,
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
    this.hook.emit({
      event: "handoff.started",
      sessionId: id,
      expiresAt: ticket.expiresAt,
      revision: session.revision,
    });
    return handleOf({ ...session, tabId: session.target.tabId }, loopbackUrl);
  }
  private ownerAllowed(session: Session, ownerId: string | undefined): boolean {
    if (ownerId === undefined || session.ownerId === undefined) return true;
    return session.ownerId === ownerId;
  }
  private checkStart(target: BrowserTargetKey, key: string, ownerId?: string): void {
    this.sweep();
    const prior = [...this.sessions.values()].find(
      (session) => targetIdentity(session.target) === key,
    );
    if (
      prior &&
      !prior.viewer &&
      this.leases.requestFor(prior.target) === prior.id &&
      this.ownerAllowed(prior, ownerId)
    )
      this.teardown(prior, this.now() >= prior.ticket.expiresAt ? "timeout" : "closed");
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
    if (!held) {
      // Re-scope the freshly opened pause gate to this session id so wrong-session resumes fail closed.
      this.gate.resume(key);
      if (!this.gate.begin(key, id))
        throw new Error("HANDOFF_ACTIVE: the tab already has a viewer or takeover");
    }
    if (!this.leases.reserve(id, target)) {
      if (!held) this.gate.resume(key, id);
      throw new Error("HANDOFF_ACTIVE: the tab already has an active remote viewer");
    }
    return id;
  }
  list(): HandoffSummary[] {
    return [
      ...[...this.sessions.values()].map((session) =>
        summaryOfSession(
          session,
          this.sessionUrl(session),
          this.gate.state(targetIdentity(session.target)),
        ),
      ),
      ...(this.unified?.list() ?? []),
    ];
  }

  stop(id: string, ownerId?: string): boolean {
    const session = this.sessions.get(id);
    if (session) {
      if (!this.ownerAllowed(session, ownerId)) return false;
      this.teardown(session, "revoked");
      return true;
    }
    return this.unified?.stop(id) ?? false;
  }

  cancel(
    id: string,
    ownerId?: string,
  ): { id: string; cancelled: boolean; outcome?: HandoffOutcome; reason?: string } {
    const session = this.sessions.get(id);
    if (session) {
      if (!this.ownerAllowed(session, ownerId))
        return { id, cancelled: false, reason: "owner-mismatch" };
      const outcome = this.teardown(session, "cancelled");
      return { id, cancelled: true, outcome };
    }
    const existing = this.outcomes.get(id);
    if (existing) return { id, cancelled: false, outcome: existing, reason: "already-ended" };
    const stopped = this.unified?.stop(id) ?? false;
    return {
      id,
      cancelled: stopped,
      ...(stopped ? { outcome: this.outcomes.record(id, "cancelled") } : {}),
    };
  }

  revoke(
    id: string,
    ownerId?: string,
  ): { id: string; revoked: boolean; outcome?: HandoffOutcome; reason?: string } {
    const session = this.sessions.get(id);
    if (session) {
      if (!this.ownerAllowed(session, ownerId))
        return { id, revoked: false, reason: "owner-mismatch" };
      const outcome = this.teardown(session, "revoked");
      return { id, revoked: true, outcome };
    }
    const existing = this.outcomes.get(id);
    if (existing) return { id, revoked: false, outcome: existing, reason: "already-ended" };
    const stopped = this.unified?.stop(id) ?? false;
    return {
      id,
      revoked: stopped,
      ...(stopped ? { outcome: this.outcomes.record(id, "revoked") } : {}),
    };
  }

  getOutcome(id: string): HandoffOutcome | undefined {
    return this.outcomes.get(id);
  }

  waitOutcome(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HandoffOutcome | undefined> {
    return this.outcomes.wait(id, timeoutMs, signal);
  }

  browserDisconnected(clientInstanceId: string): void {
    notifyBrowserDisconnected(this.sessions.values(), clientInstanceId, (session) => {
      if (session.ended) return;
      session.revision += 1;
      this.gate.browserDisconnected(targetIdentity(session.target), session.id);
      this.send(session, {
        type: "state",
        state: "browser-disconnected",
        sessionId: session.id,
        revision: session.revision,
      });
    });
  }
  browserReconnected(clientInstanceId: string): void {
    notifyBrowserReconnected(this.sessions.values(), clientInstanceId, (session) => {
      if (session.ended) return;
      const key = targetIdentity(session.target);
      session.revision += 1;
      this.gate.browserReconnected(key, false, session.id);
      const viewer = session.viewer;
      if (!viewer) return;
      this.deps.cdp.bind(session.target);
      void this.startCast(session).then(
        () => {
          if (session.ended || session.viewer !== viewer) return;
          session.revision += 1;
          this.gate.viewerConnected(key, session.id);
          this.send(session, {
            type: "state",
            state: "live",
            sessionId: session.id,
            revision: session.revision,
            expiresAt: session.ticket.expiresAt,
          });
          this.sendFocusState(session);
        },
        () => {
          if (session.ended || session.viewer !== viewer) return;
          session.revision += 1;
          this.send(session, {
            type: "state",
            state: "browser-disconnected",
            sessionId: session.id,
            revision: session.revision,
          });
        },
      );
    });
  }
  async closeAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) this.teardown(session);
    await this.unified?.closeAll();
    this.unsubscribe();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await this.closeServerIfIdle(true);
  }

  private async closeServer(server: RelayServer): Promise<void> {
    if (this.server === server) this.server = undefined;
    const closing = closeRelayServer(server);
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
  private openTunnel(session: Session, loopbackUrl: string): Promise<void> {
    return openHandoffTunnel(
      session,
      loopbackUrl,
      this.deps.spawnTunnel,
      this.dataDirectory ?? this.deps.dataDirectory,
    );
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
        this.teardown(session, expired ? "timeout" : "closed");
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
    this.server = await listenRelayServer(
      listen,
      (req, res) => this.dispatchHttp(req, res),
      (req, socket, head) => this.upgrade(req, socket, head),
    );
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
        this.teardown(session, "timeout");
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
    const revoke = handoffRevokeFromPath(pathname, [...this.publicPrefixes]);
    if (req.method === "POST" && revoke) return this.handleRevoke(req, res, revoke.token);
    const action = handoffActionFromPath(pathname, [...this.publicPrefixes]);
    if (req.method === "POST" && action) {
      if (!this.unified) return sendJson(res, 404, { error: "not found" });
      return this.unified.handleAction(req, res, action.token);
    }
    return this.page(req, res);
  }
  private handleRevoke(req: IncomingMessage, res: ServerResponse, token: string): void {
    handleRevokeHttp({
      req,
      res,
      token,
      refusal: this.refusal(req),
      sessions: this.sessions.values(),
      unspent: this.ticketUnspent(token),
      onRevoke: (session) => this.teardown(session, "revoked"),
    });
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
    renderTabHandoffPage(req, res, target.session, this.now(), this.publicUrl?.url);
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
    session.revision += 1;
    this.gate.viewerConnected(key, session.id);
    ws.on("message", (data) => this.viewerMessage(session, ws, data.toString()));
    ws.on("close", () => this.viewerClosed(session, ws));
    ws.on("error", () => undefined);
    try {
      await this.ensureCasting(session);
      if (session.ended || session.viewer !== ws) return;
      this.send(session, {
        type: "state",
        state: this.gate.state(key),
        sessionId: session.id,
        revision: session.revision,
        expiresAt: session.ticket.expiresAt,
      });
      this.sendFocusState(session);
    } catch (error) {
      if (session.ended || session.viewer !== ws) return;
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
    session.revision += 1;
    this.gate.viewerDisconnected(targetIdentity(session.target), session.id);
    if (session.reconnectGraceMs <= 0) {
      this.teardown(session, this.now() >= session.ticket.expiresAt ? "timeout" : "closed");
      return;
    }
    session.graceUntil = this.now() + session.reconnectGraceMs;
    session.graceTimer = setTimeout(() => {
      session.graceTimer = undefined;
      if (!session.ended && session.viewer === null)
        this.teardown(session, this.now() >= session.ticket.expiresAt ? "timeout" : "closed");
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
    if (session.focus) {
      const resolvedFocus = await probeFocusTargetCdp(
        (method, params) => this.deps.cdp.command(session.target, method, params),
        session.focus,
        session.cssViewport ?? session.viewport,
      );
      if (resolvedFocus) session.resolvedFocus = resolvedFocus;
      else delete session.resolvedFocus;
    }
    await this.deps.cdp.command(session.target, "Page.startScreencast", {
      format: "jpeg",
      quality: 80,
      maxWidth: 1920,
      maxHeight: 1080,
      everyNthFrame: 1,
    });
    session.casting = true;
  }
  private handleLifecycleMessage(session: Session, ws: WebSocket, candidate: unknown): boolean {
    if (session.ended) return true;
    const seq =
      typeof candidate === "object" &&
      candidate !== null &&
      typeof (candidate as { seq?: unknown }).seq === "number" &&
      Number.isInteger((candidate as { seq: number }).seq) &&
      (candidate as { seq: number }).seq >= 0
        ? (candidate as { seq: number }).seq
        : undefined;
    if (seq !== undefined) {
      if (seq <= session.lastClientSeq) {
        this.send(session, {
          type: "state-rejected",
          reason: "stale-seq",
          sessionId: session.id,
          revision: session.revision,
        });
        return true;
      }
      session.lastClientSeq = seq;
    }
    if (isRevokeMessage(candidate)) {
      if (session.revokeRequested) return true;
      session.revokeRequested = true;
      this.teardown(session, "revoked", (outcome, revision) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: "revoke-ack", ...outcome, revision }));
      });
      return true;
    }
    if (isCancelMessage(candidate)) {
      if (session.cancelRequested) return true;
      session.cancelRequested = true;
      this.teardown(session, "cancelled", (outcome, revision) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: "cancel-ack", ...outcome, revision }));
      });
      return true;
    }
    if (isDoneMessage(candidate)) {
      if (session.doneRequested) return true;
      session.doneRequested = true;
      const autoCloseMs = session.resolvedFocus?.autoCloseMs ?? session.focus?.autoCloseMs ?? 0;
      this.teardown(session, "done", (outcome, revision) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: "done-ack", ...outcome, autoCloseMs, revision }));
      });
      return true;
    }
    if (!isHandbackMessage(candidate)) return false;
    session.handbackPending = true;
    void this.leases
      .handback(session.id, session.target, () => !session.ended && session.viewer === ws)
      .then((released) => {
        session.handbackPending = false;
        if (released) {
          this.teardown(session, "handback");
        } else if (!session.ended && session.viewer === ws) {
          this.send(session, {
            type: "error",
            state: this.gate.state(targetIdentity(session.target)),
            revision: session.revision,
            message:
              "Handback was not verified. Return to the original site and try again; the tab is still held.",
          });
        }
      });
    return true;
  }
  private viewerMessage(session: Session, ws: WebSocket, raw: string): void {
    if (session.ended || session.viewer !== ws || session.handbackPending) return;
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return this.send(session, { type: "error", message: "INVALID_HANDOFF_INPUT: send JSON" });
    }
    if (this.handleLifecycleMessage(session, ws, candidate)) return;
    let commands;
    try {
      const focus = session.resolvedFocus
        ? { crop: session.resolvedFocus.crop, inputScope: session.resolvedFocus.inputScope }
        : undefined;
      commands = mapViewerInput(candidate, session.viewport, focus);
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
  private forwardFrame(
    session: Session,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    forwardScreencastFrame(
      session,
      params,
      sessionId,
      (body) => this.send(session, body),
      (frameSessionId) => this.ack(session, frameSessionId),
    );
  }
  private ack(session: Session, sessionId: unknown): void {
    if (sessionId === undefined || sessionId === null) return;
    this.deps.cdp.fire(session.target, "Page.screencastFrameAck", { sessionId });
  }

  private sendFocusState(session: Session): void {
    const msg = focusMessageOf(session);
    if (msg) this.send(session, msg);
  }

  /** Ends one session: revoke the ticket, close the viewer, stop the cast, resume the agent. */
  private teardown(
    session: Session,
    reason: HandoffOutcomeReason = "closed",
    beforeClose?: (outcome: HandoffOutcome, revision: number) => void,
  ): HandoffOutcome {
    if (session.ended) return session.outcome ?? this.outcomes.record(session.id, reason);
    session.ended = true;
    session.revision += 1;
    const { outcome, transitioned } = this.outcomes.recordTransition(session.id, reason);
    session.outcome = outcome;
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
    if (transitioned && beforeClose) beforeClose(outcome, session.revision);
    session.viewer = null;
    if (viewer && viewer.readyState === WebSocket.OPEN) {
      viewer.close(1000, "handed-back");
    }
    if (session.casting) {
      session.casting = false;
      this.deps.cdp.fire(session.target, "Page.stopScreencast", {});
      this.deps.cdp.fire(session.target, "Emulation.setFocusEmulationEnabled", { enabled: false });
    }
    this.deps.cdp.release(session.target);
    session.tunnel?.stop();
    if (this.leases.requestFor(session.target) !== session.id)
      this.gate.resume(targetIdentity(session.target), session.id);
    else this.gate.viewerDisconnected(targetIdentity(session.target), session.id);
    if (!this.sessions.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    if (transitioned)
      this.hook.emit({
        event: hookEventForReason(outcome.reason),
        sessionId: session.id,
        reason: outcome.reason,
        ...(outcome.revision !== undefined ? { revision: outcome.revision } : {}),
      });
    return outcome;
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
    return isHostAllowed(req, this.sessions.values(), this.knownPublicBases.values(), this.server);
  }
}
