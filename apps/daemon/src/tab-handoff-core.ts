// `{handoff: 'start'|'stop'|'list', ...}` over the authenticated core socket.
import type { WebSocket } from "ws";
import type { TabHandoffHub } from "./tab-handoff.js";

type RequestBody = Record<string, unknown>;

export function handleCoreHandoff(
  socket: WebSocket,
  candidate: unknown,
  hub: TabHandoffHub,
): boolean {
  const request = candidate as RequestBody | null;
  if (request?.kind !== "core.handoff" || typeof request.requestId !== "string") return false;
  if (typeof request.handoff !== "string") return false;
  const requestId = request.requestId;
  const send = (body: RequestBody) =>
    socket.send(JSON.stringify({ kind: "core.handoff.result", requestId, ...body }));
  void runHandoffCall(request, hub).then(
    (result) => send({ result }),
    (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
}

async function startHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const tabId = Number(request.tabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("Usage: graft handoff <tabId>");
  return hub.start({
    tabId,
    ...(typeof request.browser === "string" && request.browser ? { browser: request.browser } : {}),
    ...(typeof request.ttlSeconds === "number" ? { ttlSeconds: request.ttlSeconds } : {}),
    ...(typeof request.bind === "string" && request.bind ? { bind: request.bind } : {}),
    ...(typeof request.publicUrl === "string" && request.publicUrl
      ? { publicUrl: request.publicUrl }
      : {}),
    ...(typeof request.reconnectGraceSeconds === "number"
      ? { reconnectGraceSeconds: request.reconnectGraceSeconds }
      : {}),
    ...(request.tunnel === true ? { tunnel: true } : {}),
  });
}

async function runHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const action = request.handoff as string;
  if (action === "start") return startHandoffCall(request, hub);
  if (action === "stop")
    return { id: String(request.id ?? ""), stopped: hub.stop(String(request.id ?? "")) };
  if (action === "list") return hub.list();
  throw new Error(`UNSUPPORTED: handoff.${action}; use start, stop or list`);
}
