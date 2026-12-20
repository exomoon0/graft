import {
  Agent,
  request as httpRequest,
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import {
  checkDestination,
  formatAuthorityHost,
  normalizeHost,
  type AddressResolver,
  type DestinationCheck,
  type NetworkPolicy,
} from "./network-policy.js";

// A small loopback HTTP/CONNECT proxy used as Chrome's --proxy-server for managed profiles.
// Every HTTP request, WebSocket upgrade and CONNECT tunnel is checked by network-policy.ts
// before any socket is opened; connections use the checked address pin, never a fresh DNS
// lookup. With an upstream --proxy-server configured, the guard still runs first and then
// chains HTTP requests or CONNECT/SOCKS tunnels to the configured proxy.

export interface UpstreamProxy {
  scheme: "http" | "https" | "socks4" | "socks5";
  host: string;
  port: number;
}

export interface NetworkPolicyProxyOptions extends Partial<NetworkPolicy> {
  /** The profile's --proxy-server value, when configured (never a PAC URL). */
  upstreamProxy?: string | undefined;
  /** DNS resolver override for tests. */
  resolve?: AddressResolver | undefined;
}

export interface NetworkPolicyProxy {
  host: "127.0.0.1";
  port: number;
  server: ReturnType<typeof createServer>;
  close(): Promise<void>;
}

interface Target {
  host: string;
  port: number;
  path: string;
  hostHeader: string;
  scheme: string;
}

interface ProxyContext {
  upstream: UpstreamProxy | undefined;
  check(host: string, port: number): Promise<DestinationCheck>;
  trackSocket(socket: Socket): void;
}

interface TunnelTarget {
  address: string;
  family: 4 | 6;
  port: number;
}

const METADATA_RESPONSE = "Blocked by Graft network policy";
const CONNECT_TIMEOUT_MS = 15_000;

function parseUpstream(value: string): UpstreamProxy {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid upstream proxy address: ${value}`);
  }
  const scheme = parsed.protocol.replace(/:$/, "");
  if (scheme !== "http" && scheme !== "https" && scheme !== "socks4" && scheme !== "socks5")
    throw new Error(`Unsupported upstream proxy scheme: ${scheme}`);
  const host = normalizeHost(parsed.hostname);
  const port = Number(parsed.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error(`Invalid upstream proxy address: ${value}`);
  return { scheme, host, port };
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function bracketedHost(text: string): { host?: string; portText?: string } {
  const end = text.indexOf("]");
  if (end === -1) return {};
  const rest = text.slice(end + 1);
  if (!rest) return { host: text.slice(1, end) };
  if (!rest.startsWith(":")) return {};
  return { host: text.slice(1, end), portText: rest.slice(1) };
}

function plainHostPort(text: string): { host?: string; portText?: string } {
  const colon = text.lastIndexOf(":");
  if (colon === -1) return { host: text };
  return { host: text.slice(0, colon), portText: text.slice(colon + 1) };
}

function splitAuthority(
  authority: string,
  defaultPort: number,
): { host: string; port: number } | undefined {
  const text = authority.trim();
  if (!text || /[/?#@\s]/.test(text)) return undefined;
  const parsed = text.startsWith("[") ? bracketedHost(text) : plainHostPort(text);
  if (!parsed.host) return undefined;
  const port = !parsed.portText ? defaultPort : Number(parsed.portText);
  if (!validPort(port)) return undefined;
  return { host: normalizeHost(parsed.host), port };
}

function absoluteTarget(raw: string, hostHeader: string | undefined): Target | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "http" && scheme !== "ws") return undefined;
  const host = normalizeHost(url.hostname);
  const port = Number(url.port || 80);
  if (!host || !validPort(port)) return undefined;
  const path = `${url.pathname || "/"}${url.search}`;
  return { host, port, path, hostHeader: String(hostHeader ?? url.host), scheme };
}

function originTarget(req: IncomingMessage): Target | undefined {
  const hostHeader = String(req.headers.host ?? "");
  const parsed = splitAuthority(hostHeader, 80);
  if (!parsed) return undefined;
  const raw = req.url ?? "";
  const path = raw.startsWith("/") ? raw : `/${raw}`;
  return { host: parsed.host, port: parsed.port, path, hostHeader, scheme: "http" };
}

function parseTarget(req: IncomingMessage): Target | undefined {
  const raw = req.url ?? "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return absoluteTarget(raw, req.headers.host);
  return originTarget(req);
}

function connectSocket(options: {
  host: string;
  port: number;
  family?: 4 | 6;
  tls?: boolean | undefined;
  servername?: string | undefined;
}): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const socket = options.tls
      ? tlsConnect({
          host: options.host,
          port: options.port,
          ...(options.servername ? { servername: options.servername } : {}),
        })
      : netConnect({
          host: options.host,
          port: options.port,
          ...(options.family ? { family: options.family } : {}),
        });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connect timed out"));
    }, CONNECT_TIMEOUT_MS);
    socket.once("error", onError);
    socket.once(options.tls ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve(socket);
    });
  });
}

class SocketReader {
  private buffered: Buffer = Buffer.alloc(0);
  private pending:
    | {
        need?: number | undefined;
        delimiter?: Buffer | undefined;
        resolve: (value: Buffer) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  private failure: Error | undefined;
  private ended = false;

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private onData = (chunk: Buffer): void => {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    this.pump();
  };

  private onError = (error: Error): void => {
    this.failure = error;
    this.pump();
  };

  private onClose = (): void => {
    this.ended = true;
    this.pump();
  };

  readExact(length: number): Promise<Buffer> {
    return this.read({ need: length });
  }

  readUntil(delimiter: string): Promise<Buffer> {
    return this.read({ delimiter: Buffer.from(delimiter) });
  }

  private read(request: { need?: number; delimiter?: Buffer }): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.pending = { ...request, resolve, reject };
      this.pump();
    });
  }

  private pump(): void {
    const pending = this.pending;
    if (!pending) return;
    if (this.failure) return this.failPending(pending, this.failure);
    if (pending.need !== undefined) return this.pumpExact(pending, pending.need);
    if (pending.delimiter) this.pumpUntil(pending, pending.delimiter);
  }

  private failPending(pending: NonNullable<SocketReader["pending"]>, error: Error): void {
    this.pending = undefined;
    pending.reject(error);
  }

  private pumpExact(pending: NonNullable<SocketReader["pending"]>, need: number): void {
    if (this.buffered.length < need) {
      if (this.ended) this.failPending(pending, new Error("connection closed during handshake"));
      return;
    }
    const value = this.buffered.subarray(0, need);
    this.buffered = this.buffered.subarray(need);
    this.pending = undefined;
    pending.resolve(value);
  }

  private pumpUntil(pending: NonNullable<SocketReader["pending"]>, delimiter: Buffer): void {
    const index = this.buffered.indexOf(delimiter);
    if (index === -1) {
      if (this.ended) this.failPending(pending, new Error("connection closed during handshake"));
      return;
    }
    const end = index + delimiter.length;
    const value = this.buffered.subarray(0, end);
    this.buffered = this.buffered.subarray(end);
    this.pending = undefined;
    pending.resolve(value);
  }

  /** Stops reading and pushes any unread bytes back for the tunnel/response stream. */
  detach(): void {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("error", this.onError);
    this.socket.removeListener("close", this.onClose);
    this.socket.pause();
    if (this.buffered.length) this.socket.unshift(this.buffered);
    this.buffered = Buffer.alloc(0);
  }
}

function ipv6Bytes(canonical: string): Buffer | undefined {
  const groups = canonical.split(":");
  if (groups.length !== 8) return undefined;
  const bytes = Buffer.alloc(16);
  for (let index = 0; index < 8; index++) {
    const value = Number.parseInt(groups[index] ?? "", 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    bytes.writeUInt16BE(value, index * 2);
  }
  return bytes;
}

function isIpLiteral(host: string): boolean {
  return host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

async function connectViaHttpUpstream(
  upstream: UpstreamProxy,
  address: string,
  port: number,
): Promise<Socket> {
  const socket = await connectSocket({
    host: upstream.host,
    port: upstream.port,
    ...(upstream.scheme === "https"
      ? { tls: true, servername: isIpLiteral(upstream.host) ? undefined : upstream.host }
      : {}),
  });
  try {
    const authority = `${formatAuthorityHost(address)}:${port}`;
    const request = Buffer.from(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`,
    );
    const reader = new SocketReader(socket);
    socket.write(request);
    const head = await reader.readUntil("\r\n\r\n");
    reader.detach();
    const statusLine = head.toString("latin1").split("\r\n", 1)[0] ?? "";
    const status = Number(statusLine.split(" ")[1] ?? 0);
    if (status < 200 || status > 299) {
      socket.destroy();
      throw new Error(`upstream proxy refused CONNECT (${statusLine || "no status"})`);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function socks5Address(address: string, family: 4 | 6): { atyp: number; bytes: Buffer } {
  if (family === 4)
    return { atyp: 0x01, bytes: Buffer.from(address.split(".").map((part) => Number(part))) };
  const bytes = ipv6Bytes(address);
  if (!bytes) throw new Error(`cannot encode IPv6 destination ${address}`);
  return { atyp: 0x04, bytes };
}

async function readSocks5Reply(reader: SocketReader): Promise<void> {
  const head = await reader.readExact(4);
  if (head[0] !== 0x05 || head[1] !== 0x00)
    throw new Error(`upstream SOCKS5 proxy refused the connection (code ${head[1]})`);
  const replyType = head[3];
  if (replyType === 0x01) return reader.readExact(6).then(() => undefined);
  if (replyType === 0x04) return reader.readExact(18).then(() => undefined);
  if (replyType !== 0x03)
    throw new Error(`upstream SOCKS5 proxy sent an unknown address type ${replyType}`);
  const length = await reader.readExact(1);
  await reader.readExact((length[0] ?? 0) + 2);
}

async function socks5Handshake(
  socket: Socket,
  reader: SocketReader,
  address: string,
  family: 4 | 6,
  port: number,
): Promise<void> {
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
  const greeting = await reader.readExact(2);
  if (greeting[0] !== 0x05 || greeting[1] !== 0x00)
    throw new Error("upstream SOCKS5 proxy rejected the handshake");
  const { atyp, bytes } = socks5Address(address, family);
  const request = Buffer.alloc(4 + bytes.length + 2);
  request.set([0x05, 0x01, 0x00, atyp], 0);
  bytes.copy(request, 4);
  request.writeUInt16BE(port, 4 + bytes.length);
  socket.write(request);
  await readSocks5Reply(reader);
}

async function socks4Handshake(
  socket: Socket,
  reader: SocketReader,
  address: string,
  port: number,
): Promise<void> {
  const request = Buffer.alloc(9);
  request[0] = 0x04;
  request[1] = 0x01;
  request.writeUInt16BE(port, 2);
  Buffer.from(address.split(".").map((part) => Number(part))).copy(request, 4, 0, 4);
  request[8] = 0x00;
  socket.write(request);
  const reply = await reader.readExact(8);
  if (reply[0] !== 0x00 || reply[1] !== 0x5a)
    throw new Error(`upstream SOCKS4 proxy refused the connection (code ${reply[1]})`);
}

async function connectViaSocks(
  upstream: UpstreamProxy,
  address: string,
  family: 4 | 6,
  port: number,
): Promise<Socket> {
  if (upstream.scheme === "socks4" && family === 6)
    throw new Error("SOCKS4 upstream cannot reach an IPv6 destination");
  const socket = await connectSocket({ host: upstream.host, port: upstream.port });
  const reader = new SocketReader(socket);
  try {
    if (upstream.scheme === "socks5") await socks5Handshake(socket, reader, address, family, port);
    else await socks4Handshake(socket, reader, address, port);
    reader.detach();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function connectPinned(
  target: TunnelTarget,
  upstream: UpstreamProxy | undefined,
): Promise<Socket> {
  if (!upstream)
    return connectSocket({ host: target.address, port: target.port, family: target.family });
  if (upstream.scheme === "http" || upstream.scheme === "https")
    return connectViaHttpUpstream(upstream, target.address, target.port);
  return connectViaSocks(upstream, target.address, target.family, target.port);
}

function blockHttpResponse(res: ServerResponse, reason: string): void {
  const body = `${METADATA_RESPONSE}: ${reason}\n`;
  res.writeHead(403, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    connection: "close",
  });
  res.end(body);
}

function blockRawSocket(socket: Duplex, status: string, reason: string): void {
  const body = `${METADATA_RESPONSE}: ${reason}\n`;
  socket.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

function createSingleSocketAgent(open: () => Promise<Socket>): Agent {
  const agent = new Agent({ keepAlive: false });
  const createConnection = (
    _options: unknown,
    callback?: (error: Error | null, stream?: Duplex) => void,
  ): undefined => {
    open().then(
      (socket) => {
        callback?.(null, socket);
        socket.resume();
      },
      (error) => callback?.(error instanceof Error ? error : new Error(String(error))),
    );
    return undefined;
  };
  (agent as unknown as { createConnection: typeof createConnection }).createConnection =
    createConnection;
  return agent;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pumpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  open: () => ReturnType<typeof httpRequest>,
): Promise<void> {
  return new Promise((resolvePromise) => {
    let upstreamReq: ReturnType<typeof httpRequest>;
    try {
      upstreamReq = open();
    } catch (error) {
      if (!res.headersSent) blockHttpResponse(res, errorText(error));
      else res.destroy();
      resolvePromise();
      return;
    }
    upstreamReq.on("response", (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
      upstreamRes.on("end", () => resolvePromise());
    });
    upstreamReq.on("error", (error) => {
      if (!res.headersSent) blockHttpResponse(res, `upstream error: ${errorText(error)}`);
      else res.destroy();
      resolvePromise();
    });
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
      resolvePromise();
    });
    req.on("aborted", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });
}

async function forwardAbsolute(
  upstream: UpstreamProxy,
  req: IncomingMessage,
  res: ServerResponse,
  target: Target,
  destination: DestinationCheck & { ok: true },
): Promise<void> {
  const headers = { ...req.headers };
  delete headers["proxy-connection"];
  headers.host = target.hostHeader;
  const pinnedHost = formatAuthorityHost(destination.address);
  const path = `${target.scheme}://${pinnedHost}:${target.port}${target.path}`;
  const options = {
    host: upstream.host,
    port: upstream.port,
    method: req.method ?? "GET",
    path,
    headers,
    agent: false as const,
  };
  const open = (): ReturnType<typeof httpRequest> =>
    upstream.scheme === "https"
      ? httpsRequest({
          ...options,
          ...(isIpLiteral(upstream.host) ? {} : { servername: upstream.host }),
        })
      : httpRequest(options);
  await pumpRequest(req, res, open);
}

async function forwardTunneled(
  context: ProxyContext,
  req: IncomingMessage,
  res: ServerResponse,
  target: Target,
  destination: DestinationCheck & { ok: true },
): Promise<void> {
  const headers = { ...req.headers };
  delete headers["proxy-connection"];
  headers.host = target.hostHeader;
  const agent = createSingleSocketAgent(async () => {
    const socket = await connectPinned(
      { address: destination.address, family: destination.family, port: target.port },
      context.upstream,
    );
    context.trackSocket(socket);
    return socket;
  });
  try {
    await pumpRequest(req, res, () =>
      httpRequest({
        host: target.host,
        port: target.port,
        method: req.method ?? "GET",
        path: target.path,
        headers,
        agent,
      }),
    );
  } finally {
    agent.destroy();
  }
}

async function forwardHttp(
  context: ProxyContext,
  req: IncomingMessage,
  res: ServerResponse,
  target: Target,
  destination: DestinationCheck & { ok: true },
): Promise<void> {
  const upstream = context.upstream;
  if (upstream && (upstream.scheme === "http" || upstream.scheme === "https"))
    await forwardAbsolute(upstream, req, res, target, destination);
  else await forwardTunneled(context, req, res, target, destination);
}

function rawUpgradeRequest(req: IncomingMessage, path: string): string {
  const headers: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index] ?? "";
    if (name.toLowerCase() === "proxy-connection") continue;
    headers.push(`${name}: ${req.rawHeaders[index + 1] ?? ""}\r\n`);
  }
  return `${req.method ?? "GET"} ${path} HTTP/1.1\r\n${headers.join("")}\r\n`;
}

async function handleUpgrade(
  context: ProxyContext,
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
): Promise<void> {
  const target = parseTarget(req);
  if (!target) {
    blockRawSocket(clientSocket, "400 Bad Request", "invalid proxy target");
    return;
  }
  const destination = await context.check(target.host, target.port);
  if (!destination.ok) {
    blockRawSocket(clientSocket, "403 Forbidden", destination.violation.reason);
    return;
  }
  let upstreamSocket: Socket;
  try {
    upstreamSocket = await connectPinned(
      { address: destination.address, family: destination.family, port: target.port },
      context.upstream,
    );
    context.trackSocket(upstreamSocket);
  } catch (error) {
    blockRawSocket(clientSocket, "502 Bad Gateway", errorText(error));
    return;
  }
  upstreamSocket.write(rawUpgradeRequest(req, target.path));
  if (head.length) upstreamSocket.write(head);
  relaySockets(clientSocket, upstreamSocket);
}

async function handleConnect(
  context: ProxyContext,
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
): Promise<void> {
  const parsed = splitAuthority(req.url ?? "", 443);
  if (!parsed) {
    blockRawSocket(clientSocket, "400 Bad Request", "invalid CONNECT target");
    return;
  }
  const destination = await context.check(parsed.host, parsed.port);
  if (!destination.ok) {
    blockRawSocket(clientSocket, "403 Forbidden", destination.violation.reason);
    return;
  }
  let targetSocket: Socket;
  try {
    targetSocket = await connectPinned(
      { address: destination.address, family: destination.family, port: parsed.port },
      context.upstream,
    );
    context.trackSocket(targetSocket);
  } catch (error) {
    blockRawSocket(clientSocket, "502 Bad Gateway", errorText(error));
    return;
  }
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) targetSocket.write(head);
  relaySockets(clientSocket, targetSocket);
}

async function handleHttp(
  context: ProxyContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const target = parseTarget(req);
  if (!target) {
    blockHttpResponse(res, "invalid proxy target");
    return;
  }
  const destination = await context.check(target.host, target.port);
  if (!destination.ok) {
    blockHttpResponse(res, destination.violation.reason);
    return;
  }
  try {
    await forwardHttp(context, req, res, target, destination);
  } catch (error) {
    if (!res.headersSent) blockHttpResponse(res, errorText(error));
    else res.destroy();
  }
}

function relaySockets(client: Duplex, target: Socket): void {
  const destroyBoth = (): void => {
    client.destroy();
    target.destroy();
  };
  client.on("error", destroyBoth);
  target.on("error", destroyBoth);
  client.on("close", () => target.destroy());
  target.on("close", () => client.destroy());
  client.pipe(target);
  target.pipe(client);
}

function createProxyServer(context: ProxyContext): ReturnType<typeof createServer> {
  const server = createServer((req, res) => void handleHttp(context, req, res));
  server.on("connection", (socket) => context.trackSocket(socket));
  server.on("connect", (req, clientSocket, head) => {
    void handleConnect(context, req, clientSocket, head);
  });
  server.on("upgrade", (req, clientSocket, head) => {
    void handleUpgrade(context, req, clientSocket, head);
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  return server;
}

export { connectPinned };

export async function createNetworkPolicyProxy(
  options: NetworkPolicyProxyOptions = {},
): Promise<NetworkPolicyProxy> {
  const policy: NetworkPolicy = {
    allowPrivateNetwork: options.allowPrivateNetwork ?? true,
    allowLoopback: options.allowLoopback ?? true,
  };
  const upstream = options.upstreamProxy ? parseUpstream(options.upstreamProxy) : undefined;
  const sockets = new Set<Socket>();
  const trackSocket = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  };
  const context: ProxyContext = {
    upstream,
    check: (host, port) => checkDestination(host, port, policy, options.resolve),
    trackSocket,
  };
  const server = createProxyServer(context);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("network policy proxy did not get a loopback port");
  return {
    host: "127.0.0.1",
    port: address.port,
    server,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close(() => resolveClose());
      }),
  };
}
