// Server side of the pairing handshake: send the transcript-bound challenge and verify the
// client's HMAC proof. The ticket secret or persistent device credential never crosses the wire.
import type { WebSocket } from "ws";
import { PairingAuthSchema, PairingChallengeSchema } from "@graft/protocol";
import {
  deriveHandshakeKey,
  generateEphemeral,
  handshakeTranscript,
  makeProof,
  newId,
  sharedSecret,
  verifyProof,
  type PairingIdentity,
} from "./pairing-crypto.js";
import { rawText } from "./pairing-helpers.js";

export interface ServerChallengeInput {
  socket: WebSocket;
  identity: PairingIdentity;
  kind: "pair" | "resume";
  ticketId?: string;
  deviceId?: string;
  secret: string;
  clientNodeId: string;
  clientEphemeralPub: string;
  clientNonce: string;
  mode: "direct" | "relay";
  timeoutMs?: number;
}

export interface ServerChallengeResult {
  ok: boolean;
  key: Buffer;
  transcript: string;
  mode: "direct" | "relay";
}

function nextAuthFrame(socket: WebSocket, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("pairing authentication timed out"));
    }, timeoutMs);
    timer.unref?.();
    const onMessage = (data: unknown) => {
      cleanup();
      try {
        resolve(JSON.parse(rawText(data)) as unknown);
      } catch {
        reject(new Error("invalid pairing auth frame"));
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("pairing connection closed"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}

export async function serverChallengeExchange(
  input: ServerChallengeInput,
): Promise<ServerChallengeResult> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  const serverEphemeral = generateEphemeral();
  const serverNonce = newId(18);
  const transcript = handshakeTranscript({
    kind: input.kind,
    ...(input.ticketId ? { ticketId: input.ticketId } : {}),
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    serverNodeId: input.identity.nodeId,
    clientNodeId: input.clientNodeId,
    serverEphemeralPub: serverEphemeral.publicKey,
    clientEphemeralPub: input.clientEphemeralPub,
    clientNonce: input.clientNonce,
    serverNonce,
  });
  const shared = sharedSecret(serverEphemeral.privateKey, input.clientEphemeralPub);
  const key = deriveHandshakeKey(shared, input.secret, transcript);
  input.socket.send(
    JSON.stringify(
      PairingChallengeSchema.parse({
        type: "pair.challenge",
        v: 1,
        serverNodeId: input.identity.nodeId,
        serverEphemeralPub: serverEphemeral.publicKey,
        serverNonce,
        proof: makeProof(key, "server", transcript),
      }),
    ),
  );
  const candidate = await nextAuthFrame(input.socket, timeoutMs);
  const auth = PairingAuthSchema.safeParse(candidate);
  const ok = auth.success && verifyProof(key, "client", transcript, auth.data.proof);
  return { ok, key, transcript, mode: input.mode };
}
