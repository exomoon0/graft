// Requests that stay open by design (Server-Sent Events, WebSockets, multipart and other
// streaming responses) are not work the page is still waiting on. Settle and action-confirm waits
// ignore them so an open text/event-stream connection never holds network idle or receipt quiet.

const STREAM_TYPES = new Set(["eventsource", "websocket"]);

const STREAM_MIME =
  /^(?:text\/event-stream|text\/x-event-stream|multipart\/x-mixed-replace|application\/(?:x-ndjson|json-seq|stream\+json|grpc|grpc-web))/i;

export interface StreamingResponseFacts {
  type?: unknown;
  mimeType?: unknown;
  headers?: unknown;
  url?: unknown;
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { name?: unknown; value?: unknown };
      if (String(entry.name ?? "").toLowerCase() === name) return String(entry.value ?? "");
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name) return String(value ?? "");
  }
  return undefined;
}

/** A MIME or Content-Type header that denotes a long-lived stream. */
export function isStreamingContentType(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const mime = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  return STREAM_MIME.test(mime) || /event-stream/i.test(mime);
}

/** Whether a CDP Network.responseReceived response is a stream that should not hold a wait. */
export function isStreamingResponse(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const facts = response as StreamingResponseFacts;
  if (typeof facts.type === "string" && STREAM_TYPES.has(facts.type.toLowerCase())) return true;
  if (isStreamingContentType(facts.mimeType)) return true;
  if (isStreamingContentType(headerValue(facts.headers, "content-type"))) return true;
  if (typeof facts.url === "string" && /\.(?:sse|eventsource)(?:[?#]|$)/i.test(facts.url))
    return true;
  return false;
}

/** Whether a CDP Network.requestWillBeSent event is a connection type settle never waits on. */
export function isStreamingRequest(type: unknown): boolean {
  if (typeof type !== "string") return false;
  return STREAM_TYPES.has(type.toLowerCase());
}
