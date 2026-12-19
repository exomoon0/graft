// Small pure helpers shared by the pairing service and client: endpoint normalization, honest
// capability disclosure, loopback detection and ticket decoding. No secrets are logged.
import { PAIRING_PATH, type PairingCapabilities, type PairingTicket } from "@graft/protocol";
import { decodePairingTicket } from "./pairing-crypto.js";

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rawText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return String(data);
}

export function normalizeEndpoint(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Pair endpoint is empty.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Pair endpoint is not a URL: ${value}`);
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:")
    throw new Error("Pair endpoints must be ws:// or wss:// URLs.");
  if (url.username || url.password) throw new Error("Pair endpoints must not include credentials.");
  if (url.search || url.hash)
    throw new Error("Pair endpoints must not include a query or fragment.");
  if (url.pathname === "/" || url.pathname === "") url.pathname = PAIRING_PATH;
  return url.toString();
}

export function relayEndpoint(publicUrl: string): string {
  const parsed = new URL(publicUrl);
  const protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${parsed.host}${PAIRING_PATH}`;
}

export function isLoopbackPeer(address: string | undefined): boolean {
  const value = String(address ?? "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

export function displayHost(bind: string): string {
  return bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
}

export function isLoopbackBind(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "::1" || bind === "localhost";
}

export function describeCapabilities(ticket: {
  direct: string[];
  relay?: string | undefined;
  capabilities: PairingCapabilities;
  relayDetail?: string | undefined;
}): string {
  const direct = ticket.capabilities.direct
    ? `${ticket.direct.length} direct endpoint(s)`
    : "no direct endpoint";
  const relay = ticket.capabilities.relay
    ? "relay fallback (encrypted frames; the relay sees IP/timing metadata, never the ticket or keys)"
    : ticket.relayDetail
      ? `relay unavailable (${ticket.relayDetail})`
      : "no relay endpoint";
  return `${direct}; ${relay}`;
}

export function normalizePairingTicket(raw: string): PairingTicket {
  return decodePairingTicket(raw);
}

// Keep the protocol decoder referenced for callers that only need shape validation.
export { decodePairingTicket };
