import {
  CompanionRequestSchema,
  type CompanionRequest,
  type CompanionResult,
} from "@graft/protocol";
import { WebSocket } from "ws";
import { siteMapperRequest } from "./site-browser.js";
import { deliverNotification } from "./web-notifications.js";
import { deliverTrigger } from "./trigger-bridge.js";

// Requests other extensions send through Graft's browser extension (which only passes on ones the
// user allowed), plus Graft's own extension's notification relay. The model-and-chat kinds
// (model.complete, watch, task) are retired with the embedded agent: they answer as errors
// rather than silently starting anything. A boost calling a mapped site's API (sb.api) and web
// notifications need no model and keep working.

// A boost calling a mapped site's API (sb.api): Graft's site-to-api answers, no model involved.
function callSiteMapper(data: Record<string, unknown>): Promise<unknown> {
  if (typeof data.site !== "string" || typeof data.operation !== "string")
    throw new Error("A site API call needs the site and operation");
  const params = typeof data.params === "object" && data.params !== null ? data.params : {};
  const call = { siteMapper: "call", site: data.site, operation: data.operation, params };
  const pending = siteMapperRequest("site-boosts", call);
  if (!pending) throw new Error("Unsupported site API call");
  return pending;
}

async function answer(request: CompanionRequest): Promise<unknown> {
  const data = request.data;
  if (request.request === "siteMapper") return callSiteMapper(data);
  // So is a web notification: the extension only sends ones its own content script saw.
  if (request.request === "notification") return deliverNotification(data);
  // And a live trigger event (url/dom/ws/download): the extension forwards only kinds the
  // daemon's bridge synced to it, and the bridge matches and dispatches.
  if (request.request === "trigger") return deliverTrigger(data);
  throw new Error(
    `The ${request.request} companion request is no longer supported: Graft has no embedded agent. ` +
      "Use the CLI or MCP server instead.",
  );
}

export function handleCompanionMessage(socket: WebSocket, candidate: unknown): boolean {
  const parsed = CompanionRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const request = parsed.data;
  void answer(request).then(
    (value) =>
      reply(socket, { kind: "companion.result", requestId: request.requestId, ok: true, value }),
    (error: unknown) =>
      reply(socket, {
        kind: "companion.result",
        requestId: request.requestId,
        ok: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 4000),
      }),
  );
  return true;
}

function reply(socket: WebSocket, result: CompanionResult): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(result));
}
