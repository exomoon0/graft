// HTTP/status responses for the hand-off relay: JSON for socket/API refusals and a clean,
// accessible HTML page for expired/spent links or refused page requests.
import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { hostMatchesPublicBase, parseHandoffPublicUrl } from "./handoff-public-url.js";
import { tabHandoffStatusHtml } from "./tab-handoff-html.js";

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

export function sendStatusPage(
  res: ServerResponse,
  status: number,
  heading: string,
  message: string,
): void {
  const html = tabHandoffStatusHtml({ title: `${heading} · Graft`, heading, message });
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

export function refuseSocket(socket: Duplex, status: number, message: string): void {
  const reason =
    status === 403
      ? "Forbidden"
      : status === 421
        ? "Misdirected"
        : status === 404
          ? "Not Found"
          : "Unauthorized";
  const body = JSON.stringify({ error: message });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

/** True when the viewer page is reached over HTTPS (matching HTTPS public base or forwarded header). */
export function secureHandoffRequest(
  req: import("node:http").IncomingMessage,
  publicUrl: string | undefined,
): boolean {
  if (String(req.headers["x-forwarded-proto"] ?? "").toLowerCase() === "https") return true;
  const base = parseHandoffPublicUrl(publicUrl);
  if (base?.protocol === "https:") {
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!host || hostMatchesPublicBase(host, base)) return true;
  }
  return false;
}
