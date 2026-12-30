// Pure relay helpers split out of tab-handoff.ts to keep the hub under the source limits.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  handoffViewerCookiePath,
  handoffViewerCookies,
  handoffViewerSetCookie,
  safeEqualCookie,
} from "./handoff-cookies.js";
import { hostMatchesPublicBase, type HandoffPublicBase } from "./handoff-public-url.js";
import type { HandoffOutcome, HandoffOutcomeReason } from "./handoff-focus.js";
import type { HandoffHookEventName } from "./handoff-hook.js";
import { positiveNumber } from "./tab-handoff-config.js";
import { tabHandoffHtml } from "./tab-handoff-html.js";
import { secureHandoffRequest, sendJson, sendStatusPage } from "./tab-handoff-http.js";
import { frameGeometry } from "./tab-handoff-input.js";
import type { HandoffGateState } from "./tab-handoff-state.js";
import { spawnHandoffTunnel } from "./tab-handoff-tunnel.js";
import type { HandoffSummary, RelayServer, Session, TunnelSpawner } from "./tab-handoff-types.js";

export function hookEventForReason(reason: HandoffOutcomeReason): HandoffHookEventName {
  if (reason === "done") return "handoff.done";
  if (reason === "revoked") return "handoff.revoked";
  if (reason === "cancelled") return "handoff.cancelled";
  if (reason === "timeout") return "handoff.expired";
  return "handoff.closed";
}

export function focusMessageOf(session: Session): Record<string, unknown> | undefined {
  const resolved = session.resolvedFocus;
  const source = resolved ?? session.focus;
  if (!source) return undefined;
  const msg: Record<string, unknown> = {
    type: "focus",
    inputMode: source.inputMode ?? "text",
    autoCloseMs: source.autoCloseMs ?? 0,
    expiresAt: session.ticket.expiresAt,
    revision: session.revision,
    verificationRequired: true,
    approved: false,
  };
  if (resolved)
    Object.assign(msg, {
      crop: resolved.crop,
      rect: resolved.rect,
      inputScope: resolved.inputScope,
    });
  if (source.label) msg.label = source.label;
  return msg;
}

export function summaryOfSession(
  session: Session,
  url: string,
  state: HandoffGateState,
): HandoffSummary {
  const inputScope = session.resolvedFocus?.inputScope ?? session.focus?.inputScope;
  return {
    id: session.id,
    tabId: session.target.tabId,
    title: session.title,
    url,
    state,
    viewerConnected: session.viewer !== null,
    startedAt: session.startedAt,
    expiresAt: session.ticket.expiresAt,
    ...(session.focus ? { focused: true } : {}),
    ...(inputScope ? { inputScope } : {}),
    ...(session.ownerId ? { ownerId: session.ownerId } : {}),
    revision: session.revision,
    verificationRequired: true,
    approved: false,
  };
}

export function buildScreencastFrame(
  session: Session,
  params: Record<string, unknown>,
  frameSessionId: unknown,
): Record<string, unknown> | undefined {
  const metadata = (params.metadata ?? {}) as Record<string, unknown>;
  const width = positiveNumber(metadata.deviceWidth);
  const height = positiveNumber(metadata.deviceHeight);
  const geometry = frameGeometry(width, height, metadata.deviceScaleFactor, session.cssViewport);
  if (geometry) session.viewport = geometry;
  if (typeof params.data !== "string") return undefined;
  return {
    type: "frame",
    format: "jpeg",
    data: params.data,
    sessionId: frameSessionId,
    metadata: {
      timestamp: metadata.timestamp,
      deviceWidth: width,
      deviceHeight: height,
      ...(geometry?.deviceScaleFactor ? { deviceScaleFactor: geometry.deviceScaleFactor } : {}),
    },
  };
}

export function isHostAllowed(
  req: IncomingMessage,
  sessions: Iterable<Session>,
  knownPublicBases: Iterable<HandoffPublicBase>,
  server: RelayServer | undefined,
): boolean {
  for (const session of sessions) if (session.tunnel) return true;
  const host = String(req.headers.host ?? "").toLowerCase();
  for (const base of knownPublicBases) if (hostMatchesPublicBase(host, base)) return true;
  if (!server) return false;
  const { port, bind } = server;
  const formatted = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
  const names = bind === "127.0.0.1" ? ["127.0.0.1", "localhost", "[::1]"] : [formatted];
  return names.some((name) => host === `${name}:${port}`.toLowerCase());
}

export async function closeRelayServer(server: RelayServer): Promise<void> {
  for (const client of server.sockets.clients) client.terminate();
  await new Promise<void>((resolve) => server.sockets.close(() => resolve()));
  await new Promise<void>((resolve) => {
    server.http.close(() => resolve());
    server.http.closeAllConnections?.();
  });
}

export function handleRevokeHttp(input: {
  req: IncomingMessage;
  res: ServerResponse;
  token: string;
  refusal: { status: number; error: string } | undefined;
  sessions: Iterable<Session>;
  unspent: boolean;
  onRevoke: (session: Session) => HandoffOutcome;
}): void {
  const { req, res, token, refusal, sessions, unspent, onRevoke } = input;
  if (refusal) return sendJson(res, refusal.status, { error: refusal.error });
  let session: Session | undefined;
  for (const item of sessions) if (!item.ended && item.ticket.token === token) session = item;
  if (!session) return sendJson(res, 404, { error: "hand-off not found or already ended" });
  const cookies = handoffViewerCookies(req);
  if (cookies.length && !cookies.some((c) => safeEqualCookie(session.viewerCookie, c)))
    return sendJson(res, 403, { error: "this hand-off belongs to another session" });
  if (!unspent && !cookies.length) return sendJson(res, 401, { error: "unauthorized" });
  const outcome = onRevoke(session);
  sendJson(res, 200, {
    ok: true,
    id: session.id,
    status: "revoked",
    outcome,
    verificationRequired: true,
    approved: false,
  });
}

export async function listenRelayServer(
  listen: string,
  dispatchHttp: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
): Promise<RelayServer> {
  const http = createServer((req, res) => {
    void dispatchHttp(req, res).catch(() => {
      if (!res.headersSent)
        sendStatusPage(res, 500, "Hand-off failed", "The hand-off could not be served.");
      else res.end();
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  http.on("upgrade", (req, socket, head) => onUpgrade(req, socket, head));
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, listen, () => resolve());
  });
  const port = (http.address() as AddressInfo).port;
  return { http, sockets, bind: listen, port };
}

export async function openHandoffTunnel(
  session: Session,
  loopbackUrl: string,
  spawnTunnel: TunnelSpawner | undefined,
  dataDirectory: string | undefined,
): Promise<void> {
  const spawner = spawnTunnel ?? ((url: string) => spawnHandoffTunnel(url, dataDirectory));
  try {
    const tunnel = await spawner(loopbackUrl);
    if (session.ended) tunnel.stop();
    else session.tunnel = tunnel;
  } catch (error) {
    session.tunnelError = error instanceof Error ? error.message : String(error);
  }
}

export function forwardScreencastFrame(
  session: Session,
  params: Record<string, unknown>,
  sessionId: unknown,
  send: (body: Record<string, unknown>) => void,
  ack: (frameSessionId: unknown) => void,
): void {
  if (!session.casting) return;
  const frameSessionId = params.sessionId ?? sessionId;
  const frame = buildScreencastFrame(session, params, frameSessionId);
  if (frame) session.lastFrame = frame;
  if (!session.viewer || session.viewer.readyState !== WebSocket.OPEN) {
    ack(frameSessionId);
    return;
  }
  if (session.viewer.bufferedAmount > 4 * 1024 * 1024) {
    ack(frameSessionId);
    return;
  }
  if (frame) send(frame);
  ack(frameSessionId);
}

export function notifyBrowserDisconnected(
  sessions: Iterable<Session>,
  clientInstanceId: string,
  onDisconnect: (session: Session) => void,
): void {
  for (const session of sessions) {
    if (session.target.clientInstanceId !== clientInstanceId) continue;
    session.casting = false;
    onDisconnect(session);
  }
}

export function notifyBrowserReconnected(
  sessions: Iterable<Session>,
  clientInstanceId: string,
  onReconnect: (session: Session) => void,
): void {
  for (const session of sessions) {
    if (session.target.clientInstanceId !== clientInstanceId || session.ended) continue;
    onReconnect(session);
  }
}

export function renderTabHandoffPage(
  req: IncomingMessage,
  res: ServerResponse,
  session: Session,
  nowMs: number,
  fallbackPublicUrl: string | undefined,
): void {
  const remaining = Math.max(1, Math.ceil((session.ticket.expiresAt - nowMs) / 1000));
  const requestPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const cookiePath =
    session.publicUrl && requestPath.endsWith(`/handoff/${session.ticket.token}`)
      ? requestPath
      : handoffViewerCookiePath(session.ticket.token, session.publicUrl);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "set-cookie": handoffViewerSetCookie(
      session.viewerCookie,
      remaining,
      secureHandoffRequest(req, session.publicUrl ?? fallbackPublicUrl),
      cookiePath,
    ),
  });
  res.end(tabHandoffHtml(session.title));
}
