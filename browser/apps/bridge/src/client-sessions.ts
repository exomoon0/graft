import { createHash } from "node:crypto";
import { WebSocket, type RawData } from "ws";

/**
 * Live client sockets per session. A session's tabs are released (closed, claims dropped) when
 * its last client socket ends — including a worker stopped between calls, which has no cell in
 * flight for a disconnect handler to abandon. Refcounted so one client leaving never tears
 * down a session another client is still running.
 */
export class ClientSessions {
  private readonly bySession = new Map<string, Set<WebSocket>>();

  /** Records that `socket` runs cells in `session`. */
  note(socket: WebSocket | undefined, session: string): void {
    if (!socket) return;
    const clients = this.bySession.get(session) ?? new Set<WebSocket>();
    clients.add(socket);
    this.bySession.set(session, clients);
  }

  /**
   * Drops `socket` from every session and returns the sessions to release: those whose last
   * live client just left, plus any session with a cell still in flight for this socket.
   */
  ended(socket: WebSocket, runningSessions: Iterable<string>): Set<string> {
    const done = new Set(runningSessions);
    for (const [session, clients] of this.bySession)
      if (clients.delete(socket) && clients.size === 0) {
        this.bySession.delete(session);
        done.add(session);
      }
    return done;
  }
}

/** The tab id an inventory tab carries, for the bridge's tab maps. */
export function tabIdOf(tab: Record<string, unknown>): number {
  return Number((tab.target as Record<string, unknown> | undefined)?.tabId);
}

/** One wire frame as a JSON object, or undefined when it is not one. */
export function parse(raw: RawData): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(String(raw)) as unknown;
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Sends one JSON frame when the socket is open. */
export function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

/** Session names map to stable UUIDs: the extension keys REPL realms and tab ownership by them. */
export function sessionId(name: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(name))
    return name;
  const hex = createHash("sha256")
    .update("session:" + name)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
