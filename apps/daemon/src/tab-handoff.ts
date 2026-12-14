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
  cssViewportByMetrics,
  frameGeometry,
  isHandbackMessage,
  mapViewerInput,
  type HandoffViewport,
} from "./tab-handoff-input.js";

export { validateHandoffBind, type HandoffBind };

export const HANDOFF_DEFAULT_TTL_MS = 10 * 60_000;
export const HANDOFF_MAX_TTL_MS = 60 * 60_000;
export const HANDOFF_MIN_TTL_MS = 5_000;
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
}

export interface HandoffTicket {
  token: string;
  sessionId: string;
  targetKey: string;
  expiresAt: number;
}

/**
 * Short-lived single-use upgrade tickets. A ticket is spent by deleting it in the same
 * synchronous step that checks it, so a second upgrade with the same token always loses.
 */
export class HandoffTokenStore {
  private readonly tickets = new Map<string, HandoffTicket>();
  constructor(private readonly now: () => number = () => Date.now()) {}
  issue(sessionId: string, targetKey: string, ttlMs: number): HandoffTicket {
    const ticket: HandoffTicket = {
      token: randomBytes(32).toString("base64url"),
      sessionId,
      targetKey,
      expiresAt: this.now() + Math.max(0, ttlMs),
    };
    this.tickets.set(ticket.token, ticket);
    return ticket;
  }
  /** Non-spending validity check (serving the viewer page). Expired tickets read as gone. */
  peek(token: string): HandoffTicket | undefined {
    const ticket = this.tickets.get(token);
    if (!ticket) return undefined;
    if (this.expired(ticket)) {
      this.tickets.delete(token);
      return undefined;
    }
    return ticket;
  }
  /** Spends the ticket atomically: the first caller wins, every later caller gets undefined. */
  consume(token: string): HandoffTicket | undefined {
    const ticket = this.tickets.get(token);
    if (!ticket) return undefined;
    this.tickets.delete(token);
    return this.expired(ticket) ? undefined : ticket;
  }
  revoke(token: string): boolean {
    return this.tickets.delete(token);
  }
  /** Drops every unspent ticket for one tab; returns how many. */
  revokeTarget(targetKey: string): number {
    let removed = 0;
    for (const [token, ticket] of this.tickets)
      if (ticket.targetKey === targetKey && this.tickets.delete(token)) removed += 1;
    return removed;
  }
  /** Drops expired tickets; returns how many. */
  sweep(): number {
    let removed = 0;
    for (const [token, ticket] of this.tickets)
      if (this.expired(ticket) && this.tickets.delete(token)) removed += 1;
    return removed;
  }
  get size(): number {
    return this.tickets.size;
  }
  private expired(ticket: HandoffTicket): boolean {
    return this.now() >= ticket.expiresAt;
  }
}
export type HandoffGateState = "running" | "awaiting-viewer" | "live" | "browser-disconnected";
/** Per-tab pause gate: while a tab is not `running`, agent dispatch on it waits or refuses. */
export class HandoffPauseGate {
  private readonly states = new Map<string, HandoffGateState>();
  private readonly waiters = new Map<string, Set<() => void>>();
  state(key: string): HandoffGateState {
    return this.states.get(key) ?? "running";
  }
  isPaused(key: string): boolean {
    return this.state(key) !== "running";
  }
  pausedKeys(): string[] {
    return [...this.states.keys()];
  }
  /** running -> awaiting-viewer. False when the tab is already handed off. */
  begin(key: string): boolean {
    if (this.isPaused(key)) return false;
    this.states.set(key, "awaiting-viewer");
    return true;
  }
  viewerConnected(key: string): void {
    if (this.state(key) === "awaiting-viewer") this.states.set(key, "live");
  }
  browserDisconnected(key: string): void {
    const state = this.state(key);
    if (state === "awaiting-viewer" || state === "live")
      this.states.set(key, "browser-disconnected");
  }
  browserReconnected(key: string, viewerAttached: boolean): void {
    if (this.state(key) === "browser-disconnected")
      this.states.set(key, viewerAttached ? "live" : "awaiting-viewer");
  }
  /** Any paused state -> running; held dispatch resumes now. */
  resume(key: string): void {
    this.states.delete(key);
    const waiters = this.waiters.get(key);
    if (!waiters) return;
    this.waiters.delete(key);
    for (const done of waiters) done();
  }
  /** Resolves true when the tab resumed within the budget, false on timeout or abort. */
  waitResumed(key: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.isPaused(key)) return Promise.resolve(true);
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (resumed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const waiters = this.waiters.get(key);
        if (waiters) {
          waiters.delete(wake);
          if (!waiters.size) this.waiters.delete(key);
        }
        resolve(resumed);
      };
      const wake = () => finish(true);
      const onAbort = () => finish(false);
      // Not unref'd: a lone held dispatch must keep the loop (and its test) alive to its budget.
      const timer = setTimeout(() => finish(false), timeoutMs);
      let waiters = this.waiters.get(key);
      if (!waiters) this.waiters.set(key, (waiters = new Set()));
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
export interface HandoffHandle {
  id: string;
  tabId: number;
  title: string;
  url: string;
  expiresAt: number;
  bind: string;
  tunnel?: string;
  tunnelError?: string;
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

  constructor(private readonly deps: TabHandoffDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.tokens = new HandoffTokenStore(this.now);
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
    return handleOf(session, loopbackUrl);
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

  private sessionUrl(session: Session): string {
    if (session.tunnel) return `${session.tunnel.publicUrl}/handoff/${session.ticket.token}`;
    if (!this.server) return "";
    return `${serverBase(this.server, session.bind)}/handoff/${session.ticket.token}`;
  }

  private ensureSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  /** Expires sessions whose link or viewer session ran out; returns the ids ended. */
  sweep(): string[] {
    const ended: string[] = [];
    for (const session of [...this.sessions.values()])
      if (!session.ended && this.now() >= session.ticket.expiresAt) {
        this.teardown(session);
        ended.push(session.id);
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

  private page(req: IncomingMessage, res: ServerResponse): void {
    // Read-only peek: the URL token is the capability, and a clicked sent link arrives cross-site.
    // Serve a valid-token GET navigation (mode `navigate`, or none); host/socket/mutations strict.
    if (!this.hostAllowed(req))
      return sendJson(res, 421, { error: "wrong host for this hand-off link" });
    const token = handoffToken(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const session = token ? this.sessionForToken(token, false) : undefined;
    if (!session)
      return sendJson(res, 410, { error: "this hand-off link has expired or been used" });
    const mode = req.headers["sec-fetch-mode"];
    const navigation = req.method === "GET" && (mode === undefined || mode === "navigate");
    if (req.headers["sec-fetch-site"] === "cross-site" && !navigation)
      return sendJson(res, 403, { error: "cross-site request refused" });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    res.end(tabHandoffHtml(session.title));
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refused = this.refusal(req);
    const token = handoffToken(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    if (refused) return refuseSocket(socket, refused.status, refused.error);
    const session = token ? this.sessionForToken(token, true) : undefined;
    if (!session || !this.server)
      return refuseSocket(socket, 401, "this hand-off link has expired or been used");
    this.server.sockets.handleUpgrade(
      req,
      socket,
      head,
      (ws) => void this.connectViewer(session, ws),
    );
  }

  /** peek=false reads the ticket for the page; peek=true spends it for the socket upgrade. */
  private sessionForToken(token: string, spend: boolean): Session | undefined {
    const ticket = spend ? this.tokens.consume(token) : this.tokens.peek(token);
    if (!ticket) return undefined;
    const session = this.sessions.get(ticket.sessionId);
    if (!session || session.ended) return undefined;
    return session;
  }

  private async connectViewer(session: Session, ws: WebSocket): Promise<void> {
    session.viewer = ws;
    const key = targetIdentity(session.target);
    this.gate.viewerConnected(key);
    ws.on("message", (data) => this.viewerMessage(session, data.toString()));
    ws.on("close", () => {
      if (session.viewer === ws) this.teardown(session);
    });
    ws.on("error", () => undefined);
    try {
      await this.startCast(session);
      this.send(session, { type: "state", state: this.gate.state(key) });
    } catch (error) {
      this.send(session, {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      this.teardown(session);
    }
  }

  /** Focus emulation keeps a background tab painting without activating it (the cast's bracket). */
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
    if (!this.server) return false;
    const { port, bind } = this.server;
    const names = bind === "127.0.0.1" ? ["127.0.0.1", "localhost", "[::1]"] : [bind];
    return names.some((name) => host === `${name}:${port}`);
  }
}

const clampTtl = (ttlSeconds: unknown): number => {
  const seconds = typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) ? ttlSeconds : 0;
  const ms = seconds > 0 ? seconds * 1000 : HANDOFF_DEFAULT_TTL_MS;
  return Math.min(HANDOFF_MAX_TTL_MS, Math.max(HANDOFF_MIN_TTL_MS, Math.round(ms)));
};

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

function handoffToken(pathname: string): string | undefined {
  return /^\/handoff\/([^/]+)$/.exec(pathname)?.[1];
}

function serverBase(server: RelayServer, displayBind: string): string {
  const host = displayBind === "::1" ? "[::1]" : displayBind;
  return `http://${host}:${server.port}`;
}

function handleOf(session: Session, loopbackUrl: string): HandoffHandle {
  const handle: HandoffHandle = {
    id: session.id,
    tabId: session.target.tabId,
    title: session.title,
    url: session.tunnel
      ? `${session.tunnel.publicUrl}/handoff/${session.ticket.token}`
      : loopbackUrl,
    expiresAt: session.ticket.expiresAt,
    bind: session.bind,
    ...(session.tunnel ? { tunnel: session.tunnel.publicUrl } : {}),
    ...(session.tunnelError ? { tunnelError: session.tunnelError } : {}),
  };
  return handle;
}

const requestedBind = (address: string | undefined): HandoffBind => validateHandoffBind(address);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function refuseSocket(socket: Duplex, status: number, message: string): void {
  const reason = status === 403 ? "Forbidden" : status === 421 ? "Misdirected" : "Unauthorized";
  const body = JSON.stringify({ error: message });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

type RequestBody = Record<string, unknown>;

/** `{handoff: 'start'|'stop'|'list', ...}` over the authenticated core socket. */
export function handleCoreHandoff(
  socket: WebSocket,
  candidate: unknown,
  hub: TabHandoffHub,
): boolean {
  const request = candidate as RequestBody | null;
  if (request?.kind !== "core.handoff" || typeof request.requestId !== "string") return false;
  if (typeof request.handoff !== "string") return false;
  const requestId = request.requestId;
  const send = (body: RequestBody) =>
    socket.send(JSON.stringify({ kind: "core.handoff.result", requestId, ...body }));
  void runHandoffCall(request, hub).then(
    (result) => send({ result }),
    (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
}

async function startHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const tabId = Number(request.tabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("Usage: graft handoff <tabId>");
  return hub.start({
    tabId,
    ...(typeof request.browser === "string" && request.browser ? { browser: request.browser } : {}),
    ...(typeof request.ttlSeconds === "number" ? { ttlSeconds: request.ttlSeconds } : {}),
    ...(typeof request.bind === "string" && request.bind ? { bind: request.bind } : {}),
    ...(request.tunnel === true ? { tunnel: true } : {}),
  });
}

async function runHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const action = request.handoff as string;
  if (action === "start") return startHandoffCall(request, hub);
  if (action === "stop")
    return { id: String(request.id ?? ""), stopped: hub.stop(String(request.id ?? "")) };
  if (action === "list") return hub.list();
  throw new Error(`UNSUPPORTED: handoff.${action}; use start, stop or list`);
}
