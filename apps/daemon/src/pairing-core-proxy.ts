// Local loopback Core proxy for one paired host: a `pair://<id>` remote entry resolves to this
// WebSocket server, which authenticates the local CLI handshake and forwards Core frames over
// the encrypted pair link's `stream.*` frames (never exposing the host's local Core token).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { newId } from "./pairing-crypto.js";

export interface ProxyStream {
  ws: WebSocket;
  opened: boolean;
  queue: string[];
}

export interface ProxyLink {
  connected: boolean;
  streams: Map<string, ProxyStream>;
}

export interface CoreProxyHost {
  linkFor(pairingId: string): ProxyLink | undefined;
  sendFrame(pairingId: string, message: unknown): void;
  portsChanged(): Promise<void> | void;
}

interface ProxyServer {
  server: ReturnType<typeof createServer>;
  wss: WebSocketServer;
  port: number;
}

const MAX_STREAM_BUFFER = 64;

export class PairingCoreProxy {
  private readonly proxies = new Map<string, ProxyServer>();

  constructor(private readonly host: CoreProxyHost) {}

  portFor(pairingId: string): number | undefined {
    return this.proxies.get(pairingId)?.port;
  }

  async ensure(pairingId: string): Promise<void> {
    if (this.proxies.has(pairingId)) return;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    const server = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "not found" }));
    });
    server.on("upgrade", (request, socket, head) => {
      if (requestPathname(request.url) !== "/core/v1") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(pairingId, ws));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    this.proxies.set(pairingId, { server, wss, port });
    await this.host.portsChanged();
  }

  async stop(pairingId: string): Promise<void> {
    const proxy = this.proxies.get(pairingId);
    if (!proxy) return;
    this.proxies.delete(pairingId);
    for (const client of proxy.wss.clients) client.terminate();
    await new Promise<void>((resolve) => proxy.wss.close(() => resolve()));
    await new Promise<void>((resolve) => {
      proxy.server.close(() => resolve());
      proxy.server.closeAllConnections?.();
    });
    await this.host.portsChanged();
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.proxies.keys()]) await this.stop(id);
  }

  private accept(pairingId: string, ws: WebSocket): void {
    const link = this.host.linkFor(pairingId);
    if (!link || !link.connected) {
      ws.close(1011, "PAIR_LINK_OFFLINE");
      return;
    }
    let helloDone = false;
    let streamId: string | undefined;
    let pendingStream: ProxyStream | undefined;
    ws.on("message", (data) => {
      const raw = data.toString();
      if (!helloDone) {
        if (!isCoreHello(raw)) return ws.close(1008, "AUTHENTICATION_FAILED");
        helloDone = true;
        streamId = newId(12);
        const stream: ProxyStream = { ws, opened: false, queue: [] };
        pendingStream = stream;
        link.streams.set(streamId, stream);
        this.host.sendFrame(pairingId, { type: "stream.open", streamId, target: "core" });
        return;
      }
      if (!streamId || !pendingStream || ws.readyState !== WebSocket.OPEN) return;
      if (!pendingStream.opened) {
        if (pendingStream.queue.length >= MAX_STREAM_BUFFER)
          return ws.close(1008, "PAIR_STREAM_BUFFER_FULL");
        pendingStream.queue.push(raw);
        return;
      }
      this.host.sendFrame(pairingId, { type: "stream.data", streamId, data: raw });
    });
    ws.on("close", () => {
      if (!streamId) return;
      link.streams.delete(streamId);
      this.host.sendFrame(pairingId, { type: "stream.close", streamId });
    });
    ws.on("error", () => undefined);
  }
}

function requestPathname(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return undefined;
  }
}

function isCoreHello(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown };
    return parsed?.kind === "core.hello";
  } catch {
    return false;
  }
}

export function coreReadyFrame(): string {
  return JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION });
}
