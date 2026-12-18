// Loopback-only raw CDP fallback for a tab whose chrome.debugger.attach is blocked by another
// extension's chrome-extension:// frame. A Node runtime (the daemon or the bridge) resolves the
// managed profile's own debugging port from local state, verifies the DevTools endpoint and its
// page socket are loopback, and relays one page command at a time over a pooled WebSocket.
// Nothing here talks to a remote host or accepts a caller-supplied port or URL: the port comes
// from the local profile state the runtime owns, and every socket must be 127.0.0.1/::1/localhost
// on that exact port.

import { WebSocket, type RawData } from "ws";

export interface LoopbackCdpRequest {
  action?: unknown;
  tabId?: unknown;
  targetId?: unknown;
  method?: unknown;
  params?: unknown;
}

export type LoopbackCdpReply = { available: boolean } | { result: unknown } | { released: boolean };

export interface LoopbackCdpHandler {
  (request: LoopbackCdpRequest): Promise<unknown>;
  close?: () => void;
}

/** Page-level CDP domains the fallback may run; browser/target-wide commands are refused. */
const ALLOWED_DOMAINS = new Set([
  "Page",
  "Runtime",
  "DOM",
  "Input",
  "Emulation",
  "Network",
  "Accessibility",
  "CSS",
  "Log",
  "Performance",
  "Security",
  "Storage",
  "Fetch",
  "Overlay",
]);

/** Whether a CDP method is a page-level command the loopback fallback may relay. */
export function loopbackMethodAllowed(method: string): boolean {
  const match = /^([A-Za-z]+)\.([A-Za-z0-9]+)$/.exec(method);
  return Boolean(match && ALLOWED_DOMAINS.has(match[1]!));
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** A loopback DevTools hostname after stripping IPv6 brackets. */
export function loopbackHostname(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const cleaned = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(cleaned) ? cleaned : undefined;
}

/**
 * The page target's WebSocket URL, only when it is a plain ws:// loopback socket on the managed
 * profile's own port. Anything else (a different host, port, scheme, or embedded credentials)
 * is refused, so a tampered /json/list answer can never make the runtime dial out.
 */
export function loopbackPageWsUrl(port: number, target: unknown): string | undefined {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  const entry = target as { webSocketDebuggerUrl?: unknown } | null;
  const raw = typeof entry?.webSocketDebuggerUrl === "string" ? entry.webSocketDebuggerUrl : "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "ws:") return undefined;
  if (url.username || url.password) return undefined;
  if (!loopbackHostname(url.hostname)) return undefined;
  if (Number(url.port) !== port) return undefined;
  return url.href;
}

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Session {
  socket: WebSocket;
  port: number;
  targetId: string;
  pending: Map<number, PendingCall>;
  sequence: number;
  idle: ReturnType<typeof setTimeout> | undefined;
  closed: boolean;
}

interface TargetListing {
  id?: unknown;
  type?: unknown;
  webSocketDebuggerUrl?: unknown;
}

async function fetchPageTargets(port: number): Promise<TargetListing[]> {
  const reply = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!reply.ok) return [];
  const parsed = (await reply.json()) as unknown;
  return Array.isArray(parsed) ? (parsed as TargetListing[]) : [];
}

/** Finds the page target by id on the managed port's /json/list. */
async function findPageTarget(port: number, targetId: string): Promise<TargetListing | undefined> {
  const targets = await fetchPageTargets(port);
  return targets.find((entry) => entry.type === "page" && entry.id === targetId);
}

export interface LoopbackPoolOptions {
  /** How long an idle page socket stays open without a command. */
  idleMs?: number;
  /** Per-command timeout. */
  commandMs?: number;
}

/** The per-runtime pool of loopback page sockets, keyed by port and CDP target id. */
export class LoopbackCdpPool {
  private readonly sessions = new Map<string, Session>();
  private readonly idleMs: number;
  private readonly commandMs: number;

  constructor(options: LoopbackPoolOptions = {}) {
    this.idleMs = options.idleMs ?? 120_000;
    this.commandMs = options.commandMs ?? 20_000;
  }

  /** Opens (or reuses) the loopback page socket and answers whether it is reachable. */
  async probe(port: number, targetId: string): Promise<{ available: boolean }> {
    const existing = this.sessions.get(keyOf(port, targetId));
    if (existing && !existing.closed) return { available: true };
    try {
      const target = await findPageTarget(port, targetId);
      if (!target) return { available: false };
      const url = loopbackPageWsUrl(port, target);
      if (!url) return { available: false };
      await this.open(port, targetId, url);
      return { available: true };
    } catch {
      return { available: false };
    }
  }

  /** Runs one page-level CDP command over the pooled loopback socket. */
  async command(
    port: number,
    targetId: string,
    method: string,
    params: unknown,
  ): Promise<{ result: unknown }> {
    if (!loopbackMethodAllowed(method))
      throw new Error(`LOOPBACK_CDP_METHOD_DENIED: ${method} is not a page command`);
    let session = this.sessions.get(keyOf(port, targetId));
    if (!session || session.closed) {
      const target = await findPageTarget(port, targetId);
      if (!target)
        throw new Error(
          "LOOPBACK_CDP_UNAVAILABLE: the browser's debugging endpoint has no such page",
        );
      const url = loopbackPageWsUrl(port, target);
      if (!url)
        throw new Error(
          "LOOPBACK_CDP_UNAVAILABLE: the browser's debugging endpoint is not loopback",
        );
      session = await this.open(port, targetId, url);
    }
    this.touch(session);
    const result = await this.send(session, method, params);
    return { result };
  }

  /** Closes the page socket for a target (and only that target). */
  release(targetId: string): { released: boolean } {
    let released = false;
    for (const [key, session] of this.sessions)
      if (session.targetId === targetId) {
        this.close(key, session);
        released = true;
      }
    return { released };
  }

  /** Closes every pooled socket (runtime shutdown). */
  closeAll(): void {
    for (const [key, session] of [...this.sessions]) this.close(key, session);
  }

  private open(port: number, targetId: string, url: string): Promise<Session> {
    const key = keyOf(port, targetId);
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: 5_000 });
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        socket.removeAllListeners();
        socket.terminate();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Error("LOOPBACK_CDP_UNAVAILABLE: loopback debugging socket timed out")),
        5_000,
      );
      socket.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const session: Session = {
          socket,
          port,
          targetId,
          pending: new Map(),
          sequence: 0,
          idle: undefined,
          closed: false,
        };
        this.sessions.set(key, session);
        socket.on("message", (raw) => this.onMessage(session, raw));
        socket.on("close", () => this.drop(key, session, "loopback debugging socket closed"));
        socket.on("error", () => this.drop(key, session, "loopback debugging socket failed"));
        this.touch(session);
        resolve(session);
      });
      socket.once("error", () =>
        fail(
          new Error("LOOPBACK_CDP_UNAVAILABLE: could not connect to the loopback debugging socket"),
        ),
      );
    });
  }

  private send(session: Session, method: string, params: unknown): Promise<unknown> {
    const id = ++session.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`LOOPBACK_CDP_TIMEOUT: ${method} did not answer in ${this.commandMs}ms`));
      }, this.commandMs);
      session.pending.set(id, { method, resolve, reject, timer });
      try {
        session.socket.send(
          JSON.stringify({
            id,
            method,
            ...(params && typeof params === "object" ? { params } : {}),
          }),
        );
      } catch {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(new Error("LOOPBACK_CDP_UNAVAILABLE: loopback debugging socket is not open"));
      }
    });
  }

  private onMessage(session: Session, raw: RawData): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      message = JSON.parse(String(raw)) as typeof message;
    } catch {
      return;
    }
    const id = Number(message?.id);
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error)
      pending.reject(
        new Error(
          `LOOPBACK_CDP_ERROR: ${pending.method} failed: ${String(message.error.message ?? "unknown error")}`,
        ),
      );
    else pending.resolve(message.result ?? {});
  }

  private touch(session: Session): void {
    if (session.idle !== undefined) clearTimeout(session.idle);
    session.idle = setTimeout(() => {
      for (const [key, entry] of this.sessions) if (entry === session) this.close(key, entry);
    }, this.idleMs);
    session.idle.unref?.();
  }

  private drop(key: string, session: Session, reason: string): void {
    if (this.sessions.get(key) === session) this.sessions.delete(key);
    if (session.closed) return;
    session.closed = true;
    if (session.idle !== undefined) clearTimeout(session.idle);
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`LOOPBACK_CDP_UNAVAILABLE: ${reason}`));
    }
    session.pending.clear();
  }

  private close(key: string, session: Session): void {
    this.drop(key, session, "loopback debugging socket released");
    try {
      session.socket.close();
    } catch {
      session.socket.terminate();
    }
  }
}

function keyOf(port: number, targetId: string): string {
  return `${port}:${targetId}`;
}

export interface LoopbackHandlerOptions extends LoopbackPoolOptions {
  /** The managed profile's own loopback debugging port, or undefined when it has none. */
  resolvePort: () => Promise<number | undefined> | number | undefined;
  pool?: LoopbackCdpPool;
}

/**
 * Builds the runtime handler for the engine's `loopbackCdp` realm operations. A runtime without a
 * loopback port (a stock everyday Chrome, or no managed profile bound to this browser) answers
 * probe as unavailable and refuses commands honestly -- never pretends the fallback worked.
 */
export function createLoopbackCdpHandler(options: LoopbackHandlerOptions): LoopbackCdpHandler {
  const pool = options.pool ?? new LoopbackCdpPool(options);
  const handler: LoopbackCdpHandler = async (request) => {
    const action = String(request.action ?? "");
    if (action === "probe") {
      const port = await resolve(options.resolvePort);
      const targetId = typeof request.targetId === "string" ? request.targetId : "";
      if (port === undefined || !targetId) return { available: false };
      return pool.probe(port, targetId);
    }
    if (action === "command") {
      const port = await resolve(options.resolvePort);
      if (port === undefined)
        throw new Error(
          "LOOPBACK_CDP_UNAVAILABLE: this browser profile has no loopback debugging port",
        );
      const targetId = typeof request.targetId === "string" ? request.targetId : "";
      const method = typeof request.method === "string" ? request.method : "";
      if (!targetId || !method)
        throw new Error("LOOPBACK_CDP_UNAVAILABLE: a command needs a target and method");
      return pool.command(port, targetId, method, request.params);
    }
    if (action === "release") {
      const targetId = typeof request.targetId === "string" ? request.targetId : "";
      return targetId ? pool.release(targetId) : { released: false };
    }
    throw new Error(`LOOPBACK_CDP_UNAVAILABLE: unknown loopback action ${action}`);
  };
  handler.close = () => pool.closeAll();
  return handler;
}

async function resolve(
  source: () => Promise<number | undefined> | number | undefined,
): Promise<number | undefined> {
  let port: number | undefined;
  try {
    port = await source();
  } catch {
    return undefined;
  }
  return port !== undefined && Number.isSafeInteger(port) && port > 0 && port <= 65_535
    ? port
    : undefined;
}
