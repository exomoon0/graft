import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

// HTTP sessions and SSE streams for `graft mcp --http`. The server generates each session id
// (a random UUID) in the initialize response; clients then send it as `Mcp-Session-Id` on every
// later request, and an unknown or expired id gets a 404. A session is bound to the token
// identity that created it, ends on DELETE, and expires after an idle stretch with no open
// stream, so the registry cannot grow without bound.

type Json = Record<string, unknown>;
type Send = (message: Json) => void;

export const SESSION_IDLE_MS = 30 * 60_000;
export const MAX_SESSIONS = 512;
const SWEEP_MS = 60_000;

export interface HttpSession {
  id: string;
  client: string;
  createdAt: number;
  lastSeen: number;
  protocolVersion?: string;
}

export type SessionLookup =
  | { status: "ok"; session: HttpSession }
  | { status: "unknown" }
  | { status: "foreign"; session: HttpSession };

export class SessionRegistry {
  private readonly sessions = new Map<string, HttpSession>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly options: {
      idleMs?: number | undefined;
      max?: number | undefined;
      now?: (() => number) | undefined;
      hasStream?: ((sessionId: string) => boolean) | undefined;
    } = {},
  ) {
    this.timer = setInterval(
      () => this.sweep(),
      Math.min(options.idleMs ?? SESSION_IDLE_MS, SWEEP_MS),
    );
    this.timer.unref?.();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private expired(session: HttpSession): boolean {
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS;
    return (
      this.now() - session.lastSeen >= idleMs && !(this.options.hasStream?.(session.id) ?? false)
    );
  }

  /** A fresh session for `client`, or undefined when the server is at its session bound. */
  create(client: string): HttpSession | undefined {
    this.sweep();
    if (this.sessions.size >= (this.options.max ?? MAX_SESSIONS)) return undefined;
    const now = this.now();
    const session: HttpSession = { id: randomUUID(), client, createdAt: now, lastSeen: now };
    this.sessions.set(session.id, session);
    return session;
  }

  /** The session for `id` whatever client asks, expiring it first when idle too long. */
  lookup(id: string): HttpSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (this.expired(session)) {
      this.sessions.delete(id);
      return undefined;
    }
    return session;
  }

  /** A lookup that also checks ownership and refreshes the idle clock on a hit. */
  resolve(id: string, client: string): SessionLookup {
    const session = this.lookup(id);
    if (!session) return { status: "unknown" };
    if (session.client !== client) return { status: "foreign", session };
    session.lastSeen = this.now();
    return { status: "ok", session };
  }

  delete(id: string): boolean {
    return this.sessions.delete(id);
  }

  size(): number {
    return this.sessions.size;
  }

  sweep(): void {
    for (const session of [...this.sessions.values()])
      if (this.expired(session)) this.sessions.delete(session.id);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

/** Open GET event streams per session, plus which session owns each event subscription. */
export class StreamRouter {
  private readonly streams = new Map<string, Set<ServerResponse>>();
  private readonly authorizers = new WeakMap<ServerResponse, () => Promise<boolean>>();
  private readonly writes = new WeakMap<ServerResponse, Promise<void>>();
  private readonly owners = new Map<string, string>();

  has(sessionId: string): boolean {
    return this.streams.has(sessionId);
  }

  attach(sessionId: string, response: ServerResponse, authorize?: () => Promise<boolean>): void {
    if (authorize) this.authorizers.set(response, authorize);
    const set = this.streams.get(sessionId) ?? new Set<ServerResponse>();
    this.streams.set(sessionId, set);
    set.add(response);
    response.on("close", () => {
      set.delete(response);
      if (!set.size) this.streams.delete(sessionId);
    });
  }

  /** Only the session an events/subscribe reply came back on owns that subscription. */
  bindSubscription(sessionId: string, requestMethod: string, message: Json): void {
    const subscriptionId = (message.result as Json | undefined)?.subscriptionId;
    if (requestMethod === "events/subscribe" && typeof subscriptionId === "string")
      this.owners.set(subscriptionId, sessionId);
  }

  ownerOf(subscriptionId: string): string | undefined {
    return this.owners.get(subscriptionId);
  }

  releaseSubscription(subscriptionId: string): void {
    this.owners.delete(subscriptionId);
  }

  /**
   * Pushes a notification or our own request to its streams: a subscription's events go only to
   * the session that subscribed (fail closed), everything else goes to every open stream.
   */
  broadcast(message: Json): void {
    const subscription = subscriptionOf(message);
    if (subscription !== undefined) {
      for (const stream of this.streams.get(this.owners.get(subscription) ?? "") ?? [])
        this.writeAuthorized(stream, message);
      return;
    }
    for (const set of this.streams.values())
      for (const stream of set) this.writeAuthorized(stream, message);
  }

  private writeAuthorized(stream: ServerResponse, message: Json): void {
    const previous = this.writes.get(stream) ?? Promise.resolve();
    this.writes.set(
      stream,
      previous
        .then(async () => {
          if (stream.writableEnded || stream.destroyed) return;
          if (!(await (this.authorizers.get(stream)?.() ?? Promise.resolve(true)))) stream.end();
          else if (!stream.writableEnded && !stream.destroyed) writeEvent(stream, message);
        })
        .catch(() => stream.end())
        .then(() => undefined),
    );
  }

  closeSession(sessionId: string): void {
    for (const [id, owner] of this.owners) if (owner === sessionId) this.owners.delete(id);
    for (const stream of this.streams.get(sessionId) ?? []) stream.end();
    this.streams.delete(sessionId);
  }

  closeAll(): void {
    for (const set of this.streams.values()) for (const stream of set) stream.end();
    this.streams.clear();
    this.owners.clear();
  }
}

function writeEvent(stream: ServerResponse, message: Json): void {
  stream.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

/** The subscription a pushed event belongs to, if it is one (empty string: an unowned one). */
function subscriptionOf(message: Json): string | undefined {
  if (message.method !== "notifications/events/emitted") return undefined;
  const id = (message.params as Json | undefined)?.subscriptionId;
  return id === undefined ? "" : String(id);
}

export type { Send };
