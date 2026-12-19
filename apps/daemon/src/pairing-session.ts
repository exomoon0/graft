// One authenticated pair-link session: encrypted frame decode, bounded presence, client RPC
// settlement, and the encrypted Core stream that lets a paired remote use `--host` without
// exposing the host's local Core token.
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import {
  SUPPORTED_PROTOCOL_VERSION,
  PairRpcResultSchema,
  PairStreamCloseSchema,
  PairStreamDataSchema,
  PairStreamOpenSchema,
  PairingEncryptedFrameSchema,
  PairedPresenceSchema,
  type PairedPresence,
} from "@graft/protocol";
import type { PairCipher } from "./pairing-crypto.js";
import { errorText, rawText } from "./pairing-helpers.js";

export interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CoreStream {
  socket: WebSocket;
}

export interface PairSession {
  deviceId: string;
  deviceName?: string;
  clientHostName?: string;
  mode: "direct" | "relay";
  socket: WebSocket;
  cipher: PairCipher;
  presence?: PairedPresence;
  pending: Map<string, PendingRpc>;
  streams: Map<string, CoreStream>;
  closed: boolean;
}

export interface CoreConnection {
  endpoint: string;
  token: string;
}

export interface PairSessionHost {
  sendFrame(session: PairSession, message: unknown): void;
  closeSession(session: PairSession, code: number, reason: string): void;
  handleClientRpc(session: PairSession, message: unknown): void;
  coreConnection(): Promise<CoreConnection | undefined>;
}

export function sendSessionFrame(session: PairSession, message: unknown): void {
  if (session.closed || session.socket.readyState !== WebSocket.OPEN) return;
  session.socket.send(session.cipher.seal(message));
}

function decryptFrame(session: PairSession, data: unknown): unknown | undefined {
  try {
    const raw = rawText(data);
    const envelope = PairingEncryptedFrameSchema.safeParse(JSON.parse(raw) as unknown);
    if (!envelope.success) return undefined;
    return session.cipher.open(JSON.stringify(envelope.data));
  } catch {
    return undefined;
  }
}

function settleRpc(session: PairSession, message: unknown): void {
  const parsed = PairRpcResultSchema.safeParse(message);
  if (!parsed.success) return;
  const pending = session.pending.get(parsed.data.id);
  if (!pending) return;
  session.pending.delete(parsed.data.id);
  clearTimeout(pending.timer);
  if (parsed.data.ok) pending.resolve(parsed.data.result);
  else pending.reject(new Error(parsed.data.error ?? "paired RPC failed"));
}

function forwardStreamData(session: PairSession, message: unknown): void {
  const parsed = PairStreamDataSchema.safeParse(message);
  if (!parsed.success) return;
  const stream = session.streams.get(parsed.data.streamId);
  if (stream && stream.socket.readyState === WebSocket.OPEN) stream.socket.send(parsed.data.data);
}

function closeStream(session: PairSession, streamId: string): void {
  const stream = session.streams.get(streamId);
  if (!stream) return;
  session.streams.delete(streamId);
  try {
    stream.socket.close();
  } catch {
    // Already closed.
  }
}

function failStream(
  session: PairSession,
  host: PairSessionHost,
  streamId: string,
  error: string,
): void {
  host.sendFrame(session, { type: "stream.error", streamId, error: error.slice(0, 2000) });
}

function coreReady(raw: string): boolean {
  try {
    const reply = JSON.parse(raw) as { kind?: unknown };
    return reply.kind === "core.ready";
  } catch {
    return false;
  }
}

export async function openCoreStream(
  session: PairSession,
  message: unknown,
  host: PairSessionHost,
): Promise<void> {
  const parsed = PairStreamOpenSchema.safeParse(message);
  if (!parsed.success) return;
  const streamId = parsed.data.streamId;
  const connection = await host.coreConnection().catch(() => undefined);
  if (!connection)
    return failStream(session, host, streamId, "the daemon Core endpoint is not available");
  let socket: WebSocket;
  try {
    socket = new WebSocket(connection.endpoint, { perMessageDeflate: false });
  } catch (error) {
    return failStream(session, host, streamId, errorText(error));
  }
  session.streams.set(streamId, { socket });
  let ready = false;
  let settled = false;
  const fail = (error: string) => {
    if (settled) return;
    settled = true;
    session.streams.delete(streamId);
    try {
      socket.terminate();
    } catch {
      // Already closed.
    }
    failStream(session, host, streamId, error);
  };
  const timer = setTimeout(() => fail("local Core handshake timed out"), 10_000);
  timer.unref?.();
  socket.once("open", () => {
    socket.send(
      JSON.stringify({
        kind: "core.hello",
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        clientId: randomBytes(16).toString("hex"),
        surface: "cli",
        clientPid: process.pid,
        token: connection.token,
      }),
    );
  });
  socket.on("message", (data) => {
    const raw = rawText(data);
    if (!ready) {
      if (!coreReady(raw)) return fail("local Core refused the handshake");
      ready = true;
      settled = true;
      clearTimeout(timer);
      host.sendFrame(session, { type: "stream.opened", streamId });
      return;
    }
    host.sendFrame(session, { type: "stream.data", streamId, data: raw });
  });
  socket.once("error", (error) => {
    if (!ready) fail(`local Core error: ${errorText(error)}`);
  });
  socket.once("close", (code, reason) => {
    clearTimeout(timer);
    if (!ready) return fail(`local Core closed (${code}${reason ? ` ${String(reason)}` : ""})`);
    session.streams.delete(streamId);
    host.sendFrame(session, { type: "stream.close", streamId });
  });
}

function routeSessionMessage(session: PairSession, message: unknown, host: PairSessionHost): void {
  const record = message as { type?: unknown } | null;
  if (!record || typeof record.type !== "string") return;
  switch (record.type) {
    case "presence": {
      const parsed = PairedPresenceSchema.safeParse(message);
      if (parsed.success) session.presence = parsed.data;
      return;
    }
    case "rpc.result":
      settleRpc(session, message);
      return;
    case "rpc":
      host.handleClientRpc(session, message);
      return;
    case "stream.open":
      void openCoreStream(session, message, host);
      return;
    case "stream.data":
      forwardStreamData(session, message);
      return;
    case "stream.close": {
      const parsed = PairStreamCloseSchema.safeParse(message);
      if (parsed.success) closeStream(session, parsed.data.streamId);
      return;
    }
    default:
      return;
  }
}

export function handleSessionFrame(
  session: PairSession,
  data: unknown,
  host: PairSessionHost,
): void {
  if (session.closed) return;
  const message = decryptFrame(session, data);
  if (message === undefined) {
    host.closeSession(session, 1008, "PAIR_FRAME_INVALID");
    return;
  }
  routeSessionMessage(session, message, host);
}
