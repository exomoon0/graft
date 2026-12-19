import { createHash } from "node:crypto";
import { requestToken } from "./mcp-tokens.js";
import type { McpHttpCaller } from "./mcp-principals.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { MCP_MODERN_VERSION, MCP_PROTOCOLS, MCP_SESSION_META } from "@graft/protocol";
import {
  authenticate,
  corsHeaders,
  derivePublicOrigin,
  hostAllowed,
  hostnameOf,
  originAllowedAt,
  protectedResourceMetadataUrl,
  publicBasePath,
  resolveHttpMcpConfig,
  type HttpAuthMode,
  type HttpMcpConfig,
  type TokenVerifier,
} from "./mcp-http-auth.js";
import { SessionRegistry, StreamRouter, type HttpSession } from "./mcp-http-sessions.js";
import { isOAuthPath, OAuthProvider, type OAuthProviderOptions } from "./mcp-oauth.js";

// Streamable HTTP for `graft mcp --http` (MCP 2025-06-18, also 2025-03-26 and 2025-11-25):
// POST /mcp takes JSON-RPC and answers as JSON (202 for notifications), GET /mcp opens the SSE
// stream that carries notifications and our sampling requests, DELETE /mcp ends the session.
// The server issues the Mcp-Session-Id on initialize; later requests without a known session
// get a 404, a missing one a 400. Auth, Host and Origin rules live in mcp-http-auth.ts.

type Json = Record<string, unknown>;
type Send = (message: Json) => void;
type Resolution = { session: HttpSession | undefined } | { error: [number, number, string] };
type Cors = Record<string, string>;

export interface HttpMcpOptions {
  port?: number | undefined;
  host?: string | undefined;
  allowedHosts?: string[] | undefined;
  allowedOrigins?: string[] | undefined;
  publicUrl?: string | undefined;
  tokensDirectory?: string | undefined;
  /** Test seam: replaces the env-token and stored-token checks. */
  verify?: TokenVerifier | undefined;
  /** A pre-resolved config (the CLI resolves it so it can warn before serving). */
  config?: HttpMcpConfig | undefined;
  /** Test seam: idle session lifetime. */
  idleMs?: number | undefined;
  /** OAuth options/test seams (token TTLs, clock, token directory). */
  oauth?: OAuthProviderOptions | undefined;
  receive: (message: Json, send: Send, client: string, caller: McpHttpCaller) => Promise<void>;
  audit?: (line: string) => void;
}

export interface HttpMcpServer {
  url: string;
  port: number;
  host: string;
  authMode: HttpAuthMode;
  config: HttpMcpConfig;
  broadcast: Send;
  /** Admits a tunnel/funnel hostname once its public URL is known. */
  allowHost(host: string): void;
  close(): Promise<void>;
}

const MAX_BODY = 5_000_000;
const SSE_PING_MS = 25_000;
const DEFAULT_VERSION = "2025-06-18";
const SUPPORTED = new Set<string>([...MCP_PROTOCOLS, MCP_MODERN_VERSION]);

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(body === undefined ? "" : JSON.stringify(body));
}

function sendRpcError(
  response: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(response, status, { jsonrpc: "2.0", id: null, error: { code, message } }, headers);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function asMessages(parsed: unknown): Json[] | undefined {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (!list.length) return undefined;
  if (list.some((item) => !item || typeof item !== "object" || Array.isArray(item)))
    return undefined;
  return list as Json[];
}

function isReplyOnly(messages: Json[]): boolean {
  return messages.every((message) => message.id !== undefined && !message.method);
}

function toolName(message: Json): string {
  const name = (message.params as Json | undefined)?.name;
  return message.method === "tools/call" && typeof name === "string" ? ` ${name}` : "";
}

function negotiatedFor(session: HttpSession | undefined, header: string | undefined): string {
  if (session?.protocolVersion) return session.protocolVersion;
  if (header && SUPPORTED.has(header) && header !== MCP_MODERN_VERSION) return header;
  return DEFAULT_VERSION;
}

function headerId(request: IncomingMessage): string {
  const value = request.headers["mcp-session-id"];
  return typeof value === "string" ? value : "";
}

function requestedVersion(request: IncomingMessage): string | undefined {
  const value = request.headers["mcp-protocol-version"];
  return typeof value === "string" && value ? value : undefined;
}

function isWildcard(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

/** The HTTP session id becomes the REPL session, unless the caller named one in _meta. */
function withSession(message: Json, session: HttpSession | undefined): Json {
  if (!session) return message;
  const params = message.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return message;
  const meta = ((params as Json)._meta as Json | undefined) ?? {};
  return {
    ...message,
    params: {
      ...(params as Json),
      _meta: { [MCP_SESSION_META]: `http-${session.id.slice(0, 12)}`, ...meta },
    },
  };
}

class McpHttpEndpoint {
  private readonly audit: (line: string) => void;
  private readonly router = new StreamRouter();
  private readonly sessions: SessionRegistry;
  private readonly oauth: OAuthProvider;
  private server: Server | undefined;

  constructor(
    private readonly options: HttpMcpOptions,
    private readonly config: HttpMcpConfig,
  ) {
    this.audit = options.audit ?? ((line: string) => process.stderr.write(`${line}\n`));
    this.sessions = new SessionRegistry({
      idleMs: options.idleMs,
      hasStream: (id) => this.router.has(id),
    });
    this.oauth = new OAuthProvider(config, this.audit, {
      tokensDirectory: options.tokensDirectory,
      ...options.oauth,
    });
  }

  async start(): Promise<HttpMcpServer> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        if (!response.headersSent)
          sendJson(response, 500, {
            error: error instanceof Error ? error.message : String(error),
          });
      });
    });
    const server = this.server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.config.port, this.config.bindHost, () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : this.config.port;
    const shownHost = isWildcard(this.config.bindHost) ? "127.0.0.1" : this.config.bindHost;
    return {
      url: `http://${shownHost}:${port}/mcp`,
      port,
      host: this.config.bindHost,
      authMode: this.config.authMode,
      config: this.config,
      broadcast: (message) => this.router.broadcast(message),
      allowHost: (host) => {
        const name = hostnameOf(host);
        if (name) this.config.allowedHosts.add(name);
      },
      close: () => this.close(),
    };
  }

  private close(): Promise<void> {
    const server = this.server;
    this.sessions.stop();
    this.router.closeAll();
    if (!server) return Promise.resolve();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private sessionHeaders(
    session: HttpSession | undefined,
    request: IncomingMessage,
    cors: Cors,
  ): Record<string, string> {
    return {
      ...cors,
      ...(session ? { "mcp-session-id": session.id } : {}),
      "mcp-protocol-version": negotiatedFor(session, requestedVersion(request)),
    };
  }

  private created(client: string): Resolution {
    const session = this.sessions.create(client);
    return session
      ? { session }
      : { error: [503, -32603, "Too many MCP sessions; retry after one ends"] };
  }

  private resolvePostSession(
    request: IncomingMessage,
    client: string,
    messages: Json[],
  ): Resolution {
    const initialize = messages.some((message) => message.method === "initialize");
    const id = headerId(request);
    if (!id) {
      if (initialize) return this.created(client);
      if (isReplyOnly(messages)) return { session: undefined };
      return { error: [400, -32600, "Missing Mcp-Session-Id: send initialize first"] };
    }
    const found = this.sessions.resolve(id, client);
    if (found.status === "ok") return { session: found.session };
    if (found.status === "foreign")
      return { error: [403, -32600, "Session belongs to another client"] };
    if (initialize) return this.created(client);
    if (isReplyOnly(messages)) return { session: undefined };
    return { error: [404, -32600, "Session not found"] };
  }

  private resolveStreamSession(
    request: IncomingMessage,
    response: ServerResponse,
    client: string,
    cors: Cors,
  ): HttpSession | undefined {
    const id = headerId(request);
    if (!id) {
      sendRpcError(response, 400, -32600, "Missing Mcp-Session-Id", cors);
      return undefined;
    }
    const found = this.sessions.resolve(id, client);
    if (found.status === "ok") return found.session;
    if (found.status === "foreign")
      sendRpcError(response, 403, -32600, "Session belongs to another client", cors);
    else sendRpcError(response, 404, -32600, "Session not found", cors);
    return undefined;
  }

  /** Only the session that subscribed may end a subscription; another's gets unsubscribed:false. */
  private refusedUnsubscribe(
    message: Json,
    session: HttpSession | undefined,
  ): { handled: true; reply?: Json } | { handled: false } {
    if (message.method !== "events/unsubscribe" || !session) return { handled: false };
    const id = String((message.params as Json | undefined)?.subscriptionId ?? "");
    if (this.router.ownerOf(id) === session.id) {
      this.router.releaseSubscription(id);
      return { handled: false };
    }
    return {
      handled: true,
      ...(message.id === undefined
        ? {}
        : { reply: { jsonrpc: "2.0", id: message.id, result: { unsubscribed: false } } }),
    };
  }

  private identity(request: IncomingMessage, client: string, session?: HttpSession): McpHttpCaller {
    // Domains are separate so a token labelled "env-token" cannot become the environment token.
    const presented = requestToken(request.headers);
    const sessionId = session?.id ?? "http-stateless";
    if (!this.config.requireAuth && !this.options.verify)
      return { principal: "mcp:http:loopback", session: sessionId };
    if (this.config.envToken && presented === this.config.envToken && !this.options.verify)
      return {
        principal: "mcp:http:environment",
        session: sessionId,
        grantUser: "http:environment",
      };
    const label = /^[\w.:-]{1,120}$/.test(client)
      ? client
      : createHash("sha256").update(client).digest("hex");
    return {
      principal: "mcp:http:client:" + label,
      session: sessionId,
      grantUser: client,
    };
  }

  private async processMessage(
    message: Json,
    session: HttpSession | undefined,
    client: string,
    request: IncomingMessage,
    send: Send,
  ): Promise<void> {
    if (message.method) this.audit(`mcp ${client} ${String(message.method)}${toolName(message)}`);
    const refused = this.refusedUnsubscribe(message, session);
    if (refused.handled) {
      if (refused.reply) send(refused.reply);
      return;
    }
    await this.options.receive(
      withSession(message, session),
      send,
      client,
      this.identity(request, client, session),
    );
  }

  private noteReply(session: HttpSession | undefined, reply: Json): void {
    const version = (reply.result as Json | undefined)?.protocolVersion;
    if (session && typeof version === "string" && SUPPORTED.has(version))
      session.protocolVersion = version;
  }

  private async answerSingle(
    message: Json,
    session: HttpSession | undefined,
    client: string,
    request: IncomingMessage,
    response: ServerResponse,
    cors: Cors,
  ): Promise<void> {
    let answered = false;
    const send: Send = (reply) => {
      if (session) this.router.bindSubscription(session.id, String(message.method ?? ""), reply);
      if (answered) return this.router.broadcast(reply);
      answered = true;
      this.noteReply(session, reply);
      sendJson(response, 200, reply, this.sessionHeaders(session, request, cors));
    };
    await this.processMessage(message, session, client, request, send);
    if (!answered && (message.id === undefined || !message.method))
      sendJson(response, 202, undefined, this.sessionHeaders(session, request, cors));
  }

  private async answerBatch(
    messages: Json[],
    session: HttpSession | undefined,
    client: string,
    request: IncomingMessage,
    response: ServerResponse,
    cors: Cors,
  ): Promise<void> {
    const replies: Json[] = [];
    const waiters = new Map<string, () => void>();
    const done = new Map<string, Promise<void>>();
    for (const message of messages) {
      if (message.id === undefined) continue;
      const key = String(message.id);
      done.set(key, new Promise<void>((resolve) => waiters.set(key, resolve)));
    }
    for (const message of messages) {
      const send: Send = (reply) => {
        if (session) this.router.bindSubscription(session.id, String(message.method ?? ""), reply);
        this.noteReply(session, reply);
        replies.push(reply);
        if (reply.id !== undefined) waiters.get(String(reply.id))?.();
      };
      await this.processMessage(message, session, client, request, send);
    }
    await Promise.all(done.values());
    if (!replies.length)
      sendJson(response, 202, undefined, this.sessionHeaders(session, request, cors));
    else sendJson(response, 200, replies, this.sessionHeaders(session, request, cors));
  }

  private async handlePost(
    request: IncomingMessage,
    response: ServerResponse,
    client: string,
    cors: Cors,
  ): Promise<void> {
    let messages: Json[] | undefined;
    try {
      messages = asMessages(await readJson(request));
    } catch {
      return sendRpcError(response, 400, -32700, "Parse error", cors);
    }
    if (!messages) return sendRpcError(response, 400, -32600, "Invalid Request", cors);
    const resolution = this.resolvePostSession(
      request,
      this.identity(request, client).principal,
      messages,
    );
    if ("error" in resolution) {
      const [status, code, text] = resolution.error;
      return sendRpcError(response, status, code, text, cors);
    }
    const { session } = resolution;
    if (messages.length === 1)
      return this.answerSingle(messages[0] as Json, session, client, request, response, cors);
    return this.answerBatch(messages, session, client, request, response, cors);
  }

  private openStream(
    request: IncomingMessage,
    response: ServerResponse,
    client: string,
    cors: Cors,
  ): void {
    const session = this.resolveStreamSession(
      request,
      response,
      this.identity(request, client).principal,
      cors,
    );
    if (!session) return;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      ...this.sessionHeaders(session, request, cors),
    });
    response.write(": open\n\n");
    this.router.attach(session.id, response, async () => {
      if (!this.sessions.lookup(session.id)) return false;
      const stillAuthorized = await authenticate(
        this.config,
        request.headers,
        this.options.verify,
        this.options.tokensDirectory,
        (token) => this.oauth.verifyAccessToken(token),
      );
      return stillAuthorized === client;
    });
    const ping = setInterval(() => response.write(": ping\n\n"), SSE_PING_MS);
    ping.unref?.();
    response.on("close", () => clearInterval(ping));
  }

  private deleteSession(
    request: IncomingMessage,
    response: ServerResponse,
    client: string,
    cors: Cors,
  ): void {
    const session = this.resolveStreamSession(
      request,
      response,
      this.identity(request, client).principal,
      cors,
    );
    if (!session) return;
    this.sessions.delete(session.id);
    this.router.closeSession(session.id);
    sendJson(response, 204, undefined, cors);
  }

  /** Host, Origin, token and protocol-version gates after the path and OPTIONS handling. */
  private async authorize(
    request: IncomingMessage,
    response: ServerResponse,
    cors: Cors,
    publicOrigin?: string,
  ): Promise<string | undefined> {
    if (!hostAllowed(this.config, request.headers)) {
      sendJson(response, 403, { error: "Forbidden" }, cors);
      return undefined;
    }
    if (!originAllowedAt(this.config, request.headers, publicOrigin)) {
      sendJson(response, 403, { error: "Forbidden origin" }, cors);
      return undefined;
    }
    const client = await authenticate(
      this.config,
      request.headers,
      this.options.verify,
      this.options.tokensDirectory,
      (token) => this.oauth.verifyAccessToken(token),
    );
    if (!client) {
      const base = publicOrigin ?? derivePublicOrigin(this.config, request);
      const challenge = base
        ? `Bearer realm="graft-mcp", resource_metadata="${protectedResourceMetadataUrl(base)}"`
        : 'Bearer realm="graft-mcp"';
      sendJson(
        response,
        401,
        { error: "Missing or wrong token" },
        { ...cors, "www-authenticate": challenge },
      );
      return undefined;
    }
    const version = requestedVersion(request);
    if (version && !SUPPORTED.has(version)) {
      sendRpcError(response, 400, -32600, `Unsupported MCP-Protocol-Version: ${version}`, cors);
      return undefined;
    }
    return client;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      return sendRpcError(response, 400, -32600, "Invalid Request", {});
    }
    const basePath = publicBasePath(this.config.publicUrl);
    // A reverse proxy may forward the public subpath unstripped (/graft-mcp/oauth/authorize)
    // or stripped (/oauth/authorize); accept either.
    if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`)))
      pathname = pathname.slice(basePath.length) || "/";
    if (pathname === "/mcp") return this.handleMcp(request, response);
    if (!isOAuthPath(pathname, basePath))
      return sendJson(response, 404, { error: "Not found" }, {});
    return this.handleOAuth(request, response, pathname);
  }

  private async handleOAuth(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const publicOrigin = derivePublicOrigin(this.config, request);
    const cors = corsHeaders(this.config, request.headers, publicOrigin);
    if (!hostAllowed(this.config, request.headers))
      return sendJson(response, 403, { error: "Forbidden" }, cors);
    // Real Chrome sends `Origin: null` for a form submitted from a page whose referrer policy is
    // no-referrer (older consent pages, or an extension/sandbox wrapper). Only the CSRF-token
    // validated consent POST may pass with it; every other null-origin request stays refused.
    const nullOriginConsent =
      request.method === "POST" &&
      pathname === "/oauth/authorize" &&
      request.headers.origin === "null";
    if (!nullOriginConsent && !originAllowedAt(this.config, request.headers, publicOrigin))
      return sendJson(response, 403, { error: "Forbidden origin" }, cors);
    if (request.method === "OPTIONS")
      return this.preflight(request, response, cors, publicOrigin, "GET, POST, OPTIONS");
    await this.oauth.handle(request, response, pathname, cors);
  }

  private async handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const publicOrigin = derivePublicOrigin(this.config, request);
    const cors = corsHeaders(this.config, request.headers, publicOrigin);
    if (request.method === "OPTIONS")
      return this.preflight(request, response, cors, publicOrigin, "GET, POST, DELETE, OPTIONS");
    const client = await this.authorize(request, response, cors, publicOrigin);
    if (!client) return;
    if (request.method === "GET") return this.openStream(request, response, client, cors);
    if (request.method === "DELETE") return this.deleteSession(request, response, client, cors);
    if (request.method !== "POST") {
      response.setHeader("allow", "GET, POST, DELETE, OPTIONS");
      return sendJson(response, 405, { error: "Method not allowed" }, cors);
    }
    return this.handlePost(request, response, client, cors);
  }

  private preflight(
    request: IncomingMessage,
    response: ServerResponse,
    cors: Cors,
    publicOrigin?: string,
    allow = "GET, POST, DELETE, OPTIONS",
  ): void {
    if (!hostAllowed(this.config, request.headers)) {
      sendJson(response, 403, { error: "Forbidden" }, {});
      return;
    }
    if (request.headers.origin && !originAllowedAt(this.config, request.headers, publicOrigin)) {
      sendJson(response, 403, { error: "Forbidden" }, {});
      return;
    }
    response.writeHead(204, { allow, ...cors });
    response.end();
  }
}

export async function serveMcpHttp(options: HttpMcpOptions): Promise<HttpMcpServer> {
  const config =
    options.config ??
    (await resolveHttpMcpConfig({
      port: options.port,
      host: options.host,
      allowedHosts: options.allowedHosts,
      allowedOrigins: options.allowedOrigins,
      publicUrl: options.publicUrl,
      tokensDirectory: options.tokensDirectory,
    }));
  return new McpHttpEndpoint(options, config).start();
}
