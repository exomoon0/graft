// Live interactive tab hand-off (`graft handoff`): one viewer page at /handoff/<one-time-token>.
// Opening it upgrades a WebSocket, which spends the token atomically; screencast frames arrive
// and viewer mouse, key and touch input returns down the same channel. While open, the agent's
// dispatch on that tab pauses; Hand Back (or viewer close, expiry, stop) resumes it. Loopback
// bind unless a named private address is given; no cookie — the URL token is the credential.
// Pause state machine, per tab:
//   running --issue--> awaiting-viewer --viewer upgrades--> live
//   awaiting-viewer|live --browser drops--> browser-disconnected (agent stays paused)
//   browser-disconnected --browser returns--> live (viewer still attached) or awaiting-viewer
//   any paused state --hand-back | viewer close | expiry | stop--> running (agent resumes)
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserTargetKey } from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { graftDataDirectory } from "@graft/location";
import { targetIdentity } from "./browser-control-values.js";
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import { ensureTunnelBinary, spawnEphemeralTunnel } from "./tab-handoff-tunnel.js";
import { tabHandoffHtml } from "./tab-handoff-html.js";
import {
  handoffTokenFromPath,
  hostMatchesPublicBase,
  parseHandoffPublicUrl,
  type HandoffPublicBase,
} from "./handoff-public-url.js";
import { handoffViewerCookie, handoffViewerSetCookie, safeEqualCookie } from "./handoff-cookies.js";
import {
  cssViewportByMetrics,
  frameGeometry,
  isHandbackMessage,
  mapViewerInput,
  type HandoffViewport,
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
import { refuseSocket, sendStatusPage } from "./tab-handoff-http.js";
import { handleOf, requestedBind, serverBase } from "./tab-handoff-handle.js";
import type { HandoffHandle } from "./tab-handoff-handle.js";
export type { HandoffHandle } from "./tab-handoff-handle.js";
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

/** The DevTools channel the relay rides: the tab's own browser, over the browser socket. */
export interface HandoffCdpChannel {
  /** Lets screencast events for this tab flow back to the daemon. */
  bind(target: BrowserTargetKey): void;
  /** Stops that event flow again. */
  release(target: BrowserTargetKey): void;
  /** One DevTools command, answered (used to start and stop the cast). */
  command(
    target: BrowserTargetKey,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  /** One DevTools command without waiting (frame acks and viewer input). */
  fire(target: BrowserTargetKey, method: string, params: Record<string, unknown>): void;
  /** Screencast frames and detach notices from a browser, keyed by that browser and tab. */
  onEvent(
    handler: (
      clientInstanceId: string,
      tabId: number,
      method: string,
      params: Record<string, unknown>,
      sessionId?: unknown,
    ) => void,
  ): () => void;
  /** Whether the tab's browser is connected right now. */
  connected(target: BrowserTargetKey): boolean;
}

export interface ResolvedHandoffTab {
  target: BrowserTargetKey;
  chatId: string;
  title?: string;
}

/** Spawns the ephemeral public tunnel for a loopback URL; resolves once its public URL is known. */
export type TunnelSpawner = (url: string) => Promise<{ publicUrl: string; stop(): void }>;

export interface TabHandoffDeps {
  cdp: HandoffCdpChannel;
  resolveTarget(tabId: number, browser?: string): Promise<ResolvedHandoffTab>;
  now?: () => number;
  spawnTunnel?: TunnelSpawner;
  /** The daemon data directory whose `bin` holds a downloaded tunnel binary. */
  dataDirectory?: string;
  /** Public HTTPS base URL used for printed links and Host checks (reverse proxy/Tailscale). */
  publicUrl?: string;
  /** Reconnect grace after a viewer socket drops; 0 ends immediately. */
  reconnectGraceMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface HandoffSummary {
  id: string;
  tabId: number;
  title: string;
  url: string;
  state: HandoffGateState;
  viewerConnected: boolean;
  startedAt: number;
  expiresAt: number;
}

interface Session {
  id: string;
  target: BrowserTargetKey;
  chatId: string;
  title: string;
  ticket: HandoffTicket;
  startedAt: number;
  bind: string;
  viewer: WebSocket | null;
  viewerCookie: string;
  reconnectGraceMs: number;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  graceUntil: number | undefined;
  publicUrl?: string;
  viewport: HandoffViewport;
  cssViewport?: { width: number; height: number };
  casting: boolean;
  ended: boolean;
  tunnel?: { publicUrl: string; stop(): void };
  tunnelError?: string;
}

interface RelayServer {
  http: ReturnType<typeof createServer>;
  sockets: WebSocketServer;
  bind: string;
  port: number;
}

export class TabHandoffHub {
  readonly gate = new HandoffPauseGate();
  private readonly tokens: HandoffTokenStore;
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

  constructor(private readonly deps: TabHandoffDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.tokens = new HandoffTokenStore(this.now);
    const env = deps.env ?? process.env;
    const configured = deps.publicUrl ?? env.GRAFT_HANDOFF_PUBLIC_URL ?? env.GRAFT_PUBLIC_URL;
    this.setPublicUrl(configured);
    this.reconnectGraceMs = resolveReconnectGraceMs(deps.reconnectGraceMs, env);
    this.unsubscribe = deps.cdp.onEvent((clientId, tabId, method, params, sessionId) =>
      this.frame(clientId, tabId, method, params, sessionId),
    );
  }

  /** Opens a hand-off for one tab: pauses its agent dispatch and mints the single-use link. */
  async start(options: {
    tabId: number;
    browser?: string;
    ttlSeconds?: number;
    bind?: string;
    tunnel?: boolean;
    publicUrl?: string;
    reconnectGraceSeconds?: number;
  }): Promise<HandoffHandle> {
    const resolved = await this.deps.resolveTarget(options.tabId, options.browser);
    const key = targetIdentity(resolved.target);
    if ([...this.sessions.values()].some((session) => targetIdentity(session.target) === key))
      throw new Error(
        "HANDOFF_ACTIVE: this tab already has a hand-off; hand it back or stop it first",
      );
    if (this.sessions.size >= HANDOFF_MAX_SESSIONS)
      throw new Error(`HANDOFF_LIMIT: ${HANDOFF_MAX_SESSIONS} hand-offs are open; stop one first`);
    if (!this.deps.cdp.connected(resolved.target))
      throw new Error("BROWSER_OFFLINE: the tab's browser is not connected");
    const bind = requestedBind(options.bind);
    const server = await this.ensureServer(bind.listen);
    const ttlMs = clampTtl(options.ttlSeconds);
    const publicUrl = options.publicUrl ? parseHandoffPublicUrl(options.publicUrl) : this.publicUrl;
    this.rememberPublicBase(publicUrl);
    const reconnectGraceMs =
      options.reconnectGraceSeconds !== undefined
        ? clampReconnectGraceSeconds(options.reconnectGraceSeconds)
        : this.reconnectGraceMs;
    const id = randomUUID().slice(0, 8);
    const ticket = this.tokens.issue(id, key, ttlMs);
    const session: Session = {
      id,
      target: resolved.target,
      chatId: resolved.chatId,
      title: resolved.title ?? "",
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
    if (!this.gate.begin(key)) {
      this.teardown(session);
      throw new Error("HANDOFF_ACTIVE: this tab already has a hand-off");
    }
    this.deps.cdp.bind(resolved.target);
    this.ensureSweeper();
    const loopbackUrl = `${serverBase(server, bind.display)}/handoff/${ticket.token}`;
    if (options.tunnel) await this.openTunnel(session, loopbackUrl);
    return handleOf({ ...session, tabId: session.target.tabId }, loopbackUrl);
  }
  list(): HandoffSummary[] {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      tabId: session.target.tabId,
      title: session.title,
      url: this.sessionUrl(session),
      state: this.gate.state(targetIdentity(session.target)),
      viewerConnected: session.viewer !== null,
      startedAt: session.startedAt,
      expiresAt: session.ticket.expiresAt,
    }));
  }

  /** Stops a hand-off by id (the CLI/agent path): revoke, close the viewer, resume the agent. */
  stop(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.teardown(session);
    return true;
  }

  /** The tab's browser dropped: frames stop, the agent stays paused, the viewer stays open. */
  browserDisconnected(clientInstanceId: string): void {
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId) continue;
      session.casting = false;
      this.gate.browserDisconnected(targetIdentity(session.target));
      this.send(session, { type: "state", state: "browser-disconnected" });
    }
  }

  /** The tab's browser is back: rebind events and restart the cast for an attached viewer. */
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

  /** The daemon data directory, set at startup so the tunnel cache lands beside daemon data. */
  setDataDirectory(directory: string): void {
    this.dataDirectory = directory;
  }
  private dataDirectory: string | undefined;
  private async openTunnel(session: Session, loopbackUrl: string): Promise<void> {
    const spawner = this.deps.spawnTunnel ?? ((url: string) => this.spawnTunnelWithBinary(url));
    try {
      const tunnel = await spawner(loopbackUrl);
      if (session.ended) tunnel.stop();
      else session.tunnel = tunnel;
    } catch (error) {
      // A missing or failing tunnel binary never blocks the loopback link.
      session.tunnelError = error instanceof Error ? error.message : String(error);
    }
  }

  /** Zero-config path: find or verified-download the tunnel binary, then spawn it. */
  private async spawnTunnelWithBinary(url: string): Promise<{ publicUrl: string; stop(): void }> {
    const binDir = join(
      this.dataDirectory ?? this.deps.dataDirectory ?? graftDataDirectory(),
      "bin",
    );
    const resolved = await ensureTunnelBinary({
      binDir,
      log: (line) => process.stderr.write(`[graft-handoff] ${line}\n`),
    });
    return spawnEphemeralTunnel(url, resolved.command);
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

  /** Expires sessions whose link or viewer session ran out; returns the ids ended. */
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
    return ended;
  }
  private async ensureServer(listen: string): Promise<RelayServer> {
    // Lazy rebind: the relay stays bound at zero sessions (spent links answer 401/410,
    // never ECONNREFUSED) and is closed + rebound only here, when a new hand-off wants a
    // different address (`--bind 100.x` -> end -> `--tunnel` on 127.0.0.1 must not meet
    // HANDOFF_BIND_IN_USE). While any session is live the current bind still wins.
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
    const http = createServer((req, res) => this.page(req, res));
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
  private secureRequest(req: IncomingMessage, session: Session): boolean {
    const base = parseHandoffPublicUrl(session.publicUrl ?? this.publicUrl?.url);
    if (base?.protocol === "https:") return true;
    return String(req.headers["x-forwarded-proto"] ?? "").toLowerCase() === "https";
  }
  private pageTarget(
    req: IncomingMessage,
    res: ServerResponse,
  ): { session: Session; token: string; unspent: boolean } | undefined {
    if (!this.hostAllowed(req)) {
      sendStatusPage(
        res,
        421,
        "Wrong host for this link",
        "This hand-off link must be opened on the host it was created for.",
      );
      return undefined;
    }
    const token = this.tokenFromRequest(req);
    const session = token ? this.sessionByToken(token) : undefined;
    if (!session) {
      sendStatusPage(
        res,
        410,
        "This hand-off link has expired or been used",
        "Ask Graft for a new link if you still need to take over the tab.",
      );
      return undefined;
    }
    const cookie = handoffViewerCookie(req);
    if (cookie && !safeEqualCookie(session.viewerCookie, cookie)) {
      sendStatusPage(
        res,
        403,
        "This hand-off belongs to another session",
        "Open the link from the browser that first opened it, or ask Graft for a new link.",
      );
      return undefined;
    }
    const unspent = token ? this.ticketUnspent(token) : false;
    if (!unspent && !cookie) {
      sendStatusPage(
        res,
        410,
        "This hand-off link has already been opened",
        "Refresh from the browser that opened it, or ask Graft for a new link.",
      );
      return undefined;
    }
    return { session, token: token ?? "", unspent };
  }
  private page(req: IncomingMessage, res: ServerResponse): void {
    // Read-only peek: the URL token is the capability, and a clicked sent link arrives cross-site.
    // Serve a valid-token GET navigation (mode `navigate`, or none); host/socket/mutations strict.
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
    const remaining = Math.max(1, Math.ceil((target.session.ticket.expiresAt - this.now()) / 1000));
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "set-cookie": handoffViewerSetCookie(
        target.session.viewerCookie,
        remaining,
        this.secureRequest(req, target.session),
      ),
    });
    res.end(tabHandoffHtml(target.session.title));
  }
  private refuseUpgrade(socket: Duplex, message: string): undefined {
    refuseSocket(socket, 401, message);
    return undefined;
  }
  private spendUpgrade(
    session: Session,
    token: string,
    cookie: string,
    socket: Duplex,
  ): Session | undefined {
    if (cookie && !safeEqualCookie(session.viewerCookie, cookie))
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
    const cookie = handoffViewerCookie(req);
    const unspent = token ? this.ticketUnspent(token) : false;
    if (unspent) return this.spendUpgrade(session, token ?? "", cookie, socket);
    if (!cookie || !safeEqualCookie(session.viewerCookie, cookie))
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
    const previous = session.viewer;
    session.viewer = ws;
    if (previous && previous !== ws && previous.readyState === WebSocket.OPEN)
      previous.close(1000, "replaced");
    this.gate.viewerConnected(key);
    ws.on("message", (data) => this.viewerMessage(session, data.toString()));
    ws.on("close", () => this.viewerClosed(session, ws));
    ws.on("error", () => undefined);
    try {
      if (!session.casting) await this.startCast(session);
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
    // CSS viewport for the frame scale derivation (forwardFrame); best-effort.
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
  private viewerMessage(session: Session, raw: string): void {
    if (session.ended) return;
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return this.send(session, { type: "error", message: "INVALID_HANDOFF_INPUT: send JSON" });
    }
    if (isHandbackMessage(candidate)) {
      this.teardown(session);
      return;
    }
    let commands;
    try {
      // Mapper errors never carry a paste payload, so this reply cannot echo clipboard text.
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
  private forwardFrame(
    session: Session,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    if (!session.casting || !session.viewer || session.viewer.readyState !== WebSocket.OPEN) return;
    const frameSessionId = params.sessionId ?? sessionId;
    if (session.viewer.bufferedAmount > 4 * 1024 * 1024) {
      this.ack(session, frameSessionId);
      return;
    }
    const metadata = (params.metadata ?? {}) as Record<string, unknown>;
    const width = positiveNumber(metadata.deviceWidth);
    const height = positiveNumber(metadata.deviceHeight);
    const geometry = frameGeometry(width, height, metadata.deviceScaleFactor, session.cssViewport);
    if (geometry) session.viewport = geometry;
    const data = typeof params.data === "string" ? params.data : undefined;
    if (data)
      this.send(session, {
        type: "frame",
        format: "jpeg",
        data,
        sessionId: frameSessionId,
        metadata: {
          timestamp: metadata.timestamp,
          deviceWidth: width,
          deviceHeight: height,
          ...(geometry?.deviceScaleFactor ? { deviceScaleFactor: geometry.deviceScaleFactor } : {}),
        },
      });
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
    this.gate.resume(targetIdentity(session.target));
    if (!this.sessions.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    // Last session gone: the relay stays bound (see ensureServer lazy rebind) so the spent
    // link answers 401/410 cleanly instead of refusing the connection outright.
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
    const names = bind === "127.0.0.1" ? ["127.0.0.1", "localhost", "[::1]"] : [bind];
    return names.some((name) => host === `${name}:${port}`);
  }
}
