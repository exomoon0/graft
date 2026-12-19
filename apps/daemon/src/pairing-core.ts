// Core route for zero-config P2P pairing (`graft remote pair` / `graft remote join` / status /
// revoke). Replies never contain tickets, credentials or private keys beyond the one-time ticket
// the explicit `create` action returns to the local CLI.
import { WebSocket } from "ws";
import {
  CorePairRequestSchema,
  CorePairResultSchema,
  scrubSecretText,
  type CorePairRequest,
} from "@graft/protocol";
import type { PairLinkManager } from "./pairing-client.js";
import type { PairingService } from "./pairing-service.js";

export interface PairingCoreDeps {
  service: PairingService;
  client: PairLinkManager;
}

function send(socket: WebSocket, body: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body));
}

function errorText(error: unknown): string {
  return scrubSecretText(error instanceof Error ? error.message : String(error)).slice(0, 2000);
}

async function createAction(deps: PairingCoreDeps, request: CorePairRequest): Promise<unknown> {
  return deps.service.createTicket({
    ...(request.direct ? { direct: request.direct } : {}),
    ...(request.relay !== undefined ? { relay: request.relay } : {}),
  });
}

async function joinAction(deps: PairingCoreDeps, request: CorePairRequest): Promise<unknown> {
  if (!request.ticket) throw new Error("PAIR_TICKET_INVALID: a pairing ticket is required");
  const joined = await deps.client.join(request.ticket, {
    ...(request.name ? { name: request.name } : {}),
  });
  const proxyPort = deps.client
    .list()
    .find((item) => item.pairingId === joined.pairingId)?.proxyPort;
  return { ...joined, ...(proxyPort !== undefined ? { proxyPort } : {}) };
}

function statusAction(deps: PairingCoreDeps): unknown {
  return {
    devices: deps.service.listDevices(),
    pairings: deps.client.list(),
    server: {
      direct: Boolean(deps.service.directBind),
      relay: Boolean(deps.service.relayPublicBase()),
    },
  };
}

async function revokeAction(deps: PairingCoreDeps, request: CorePairRequest): Promise<unknown> {
  const id = request.deviceId?.trim();
  if (!id) throw new Error("PAIR_REVOKE_INVALID: deviceId is required");
  // Defer closing the revoked live session briefly so this reply can cross it first.
  const deviceRemoved = await deps.service.revokeDevice(id, { deferCloseMs: 50 });
  const pairingRemoved = await deps.client.remove(id);
  return { deviceRemoved, pairingRemoved };
}

async function runAction(deps: PairingCoreDeps, request: CorePairRequest): Promise<unknown> {
  if (request.action === "create") return createAction(deps, request);
  if (request.action === "join") return joinAction(deps, request);
  if (request.action === "status") return statusAction(deps);
  if (request.action === "revoke") return revokeAction(deps, request);
  throw new Error(`UNSUPPORTED: core.pair.${request.action}`);
}

export function handleCorePair(
  socket: WebSocket,
  candidate: unknown,
  deps: PairingCoreDeps | undefined,
): boolean {
  const parsed = CorePairRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId, action } = parsed.data;
  if (!deps) {
    send(
      socket,
      CorePairResultSchema.parse({
        kind: "core.pair.result",
        requestId,
        ok: false,
        action,
        error: "P2P pairing is not running in this daemon",
      }),
    );
    return true;
  }
  void runAction(deps, parsed.data).then(
    (result) =>
      send(
        socket,
        CorePairResultSchema.parse({
          kind: "core.pair.result",
          requestId,
          ok: true,
          action,
          result,
        }),
      ),
    (error: unknown) =>
      send(
        socket,
        CorePairResultSchema.parse({
          kind: "core.pair.result",
          requestId,
          ok: false,
          action,
          error: errorText(error),
        }),
      ),
  );
  return true;
}
