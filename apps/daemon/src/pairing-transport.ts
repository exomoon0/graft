// Pluggable transport for the pairing link. Production uses WebSocket (direct ws:// or a relay
// wss:// such as a cloudflared quick tunnel); tests inject an in-memory connector. Direct
// candidates are tried first, then the relay; the chosen mode is reported honestly.
import { WebSocket } from "ws";

export interface PairSocket {
  send(raw: string): void;
  close(): void;
  onMessage(handler: (raw: string) => void): () => void;
  onClose(handler: (code: number, reason: string) => void): void;
}

export type PairConnector = (url: string, timeoutMs: number) => Promise<PairSocket>;

export interface PairEndpointSet {
  direct: string[];
  relay?: string;
}

export interface PairEndpointChoice {
  socket: PairSocket;
  mode: "direct" | "relay";
  endpoint: string;
}

export const PAIR_DIRECT_TIMEOUT_MS = 4_000;
export const PAIR_RELAY_TIMEOUT_MS = 10_000;

function websocketSocket(socket: WebSocket): PairSocket {
  const messages = new Set<(raw: string) => void>();
  const closes = new Set<(code: number, reason: string) => void>();
  let closed = false;
  const notifyClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    for (const handler of closes) handler(code, reason);
  };
  socket.on("message", (data) => {
    const text = Buffer.isBuffer(data)
      ? data.toString("utf8")
      : Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.from(data as ArrayBuffer).toString("utf8");
    for (const handler of messages) handler(text);
  });
  socket.on("close", (code, reason) => notifyClose(code, String(reason)));
  socket.on("error", () => undefined);
  return {
    send(raw: string) {
      if (socket.readyState === WebSocket.OPEN) socket.send(raw);
    },
    close() {
      try {
        socket.terminate();
      } catch {
        // Already closed.
      }
      notifyClose(1000, "closed");
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
    },
  };
}

export const connectPairWebSocket: PairConnector = (url, timeoutMs) =>
  new Promise((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { handshakeTimeout: timeoutMs, perMessageDeflate: false });
    } catch (error) {
      reject(new Error(`pair transport could not start: ${errorText(error)}`));
      return;
    }
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          socket.terminate();
        } catch {
          // Already closed.
        }
        reject(error);
      } else resolve(websocketSocket(socket));
    };
    const timer = setTimeout(
      () => finish(new Error("pair transport connection timed out")),
      timeoutMs,
    );
    timer.unref?.();
    socket.once("open", () => finish());
    socket.once("unexpected-response", (_request, response) => {
      finish(new Error(`pair transport refused the connection (HTTP ${response.statusCode ?? 0})`));
    });
    socket.once("error", (error) =>
      finish(new Error(`pair transport failed: ${errorText(error)}`)),
    );
    socket.once("close", (code, reason) =>
      finish(new Error(`pair transport closed (${code}${reason ? ` ${String(reason)}` : ""})`)),
    );
  });

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Connects to the first working endpoint (direct first, then relay). `attempt` performs the
 * handshake; a failed handshake closes that socket and falls through to the next candidate.
 */
export async function connectWithFallback<T>(
  endpoints: PairEndpointSet,
  attempt: (choice: PairEndpointChoice) => Promise<T>,
  options: {
    connect?: PairConnector;
    directTimeoutMs?: number;
    relayTimeoutMs?: number;
  } = {},
): Promise<T> {
  const connect = options.connect ?? connectPairWebSocket;
  const candidates: { url: string; mode: "direct" | "relay"; timeoutMs: number }[] = [
    ...endpoints.direct.map((url) => ({
      url,
      mode: "direct" as const,
      timeoutMs: options.directTimeoutMs ?? PAIR_DIRECT_TIMEOUT_MS,
    })),
    ...(endpoints.relay
      ? [
          {
            url: endpoints.relay,
            mode: "relay" as const,
            timeoutMs: options.relayTimeoutMs ?? PAIR_RELAY_TIMEOUT_MS,
          },
        ]
      : []),
  ];
  const failures: string[] = [];
  for (const candidate of candidates) {
    let socket: PairSocket | undefined;
    try {
      socket = await connect(candidate.url, candidate.timeoutMs);
      return await attempt({ socket, mode: candidate.mode, endpoint: candidate.url });
    } catch (error) {
      socket?.close();
      failures.push(`${candidate.mode}: ${errorText(error)}`);
    }
  }
  throw new Error(
    `PAIR_TRANSPORT_UNAVAILABLE: could not reach the pairing host (${failures.join("; ") || "no direct or relay endpoint in the ticket"}). ` +
      "Create a fresh ticket with graft remote pair and retry.",
  );
}
