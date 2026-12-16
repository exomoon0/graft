// page.network.body(id, {decode | as}) and page.network.get(id): the recorded bytes, decoded.
import type { NetworkEntry } from "./native-browser-network-format.js";
import { bodyPreview } from "./native-browser-network-wait.js";
import {
  redactEntryBody,
  redactHarBody,
  secretHeaderValues,
} from "./native-browser-network-format.js";
import {
  decodeRequestPayload,
  decodeWireBytes,
  fromBase64,
  type DecodeMode,
} from "./wire-decode.js";

const MODES = new Set(["auto", "json", "protobuf", "jspb", "rsc", "json-seq", "text", "bytes"]);
/** The same bound browser.fetch({as: 'base64'}) uses. */
const MAX_BINARY = 16_000_000;

/** The body decoded along the wire ladder, or as bounded raw base64. */
export function wireBodyOf(entry: NetworkEntry, options: Record<string, unknown>): unknown {
  const bytes = bytesOf(entry);
  const mime = entry.mimeType ?? entry.responseHeaders?.["content-type"] ?? "";
  if (!bytes)
    return { unavailable: true, reason: entry.bodyDropped ? "dropped to save memory" : "no body" };
  const truncated = entry.bodyTruncated === true || bytes.byteLength < (entry.size ?? 0);
  if (options.as === "base64") {
    if (bytes.byteLength > MAX_BINARY) return { truncated: true, bytes: bytes.byteLength, mime };
    return { base64: base64Of(entry, bytes), bytes: bytes.byteLength, mime, truncated };
  }
  const mode = String(options.decode ?? "auto");
  if (!MODES.has(mode)) throw new Error("decode must be one of: " + [...MODES].join(", "));
  const result = decodeWireBytes(bytes, { mime, url: entry.url, mode: mode as DecodeMode });
  const redacted = redactDecodedResult(entry, result);
  return { ...redacted, truncated: redacted.truncated || truncated };
}

/** Decoded wire bodies can echo a header secret back (a JSON token, a text log); redact it. */
function redactDecodedResult(
  entry: NetworkEntry,
  result: { format: string; value?: unknown; truncated?: boolean },
): { format: string; value?: unknown; truncated?: boolean } {
  const secrets = secretHeaderValues(entry.requestHeaders, entry.responseHeaders);
  if (!secrets.length) return result;
  if (typeof result.value === "string")
    return { ...result, value: redactHarBody(result.value, false, secrets) };
  if (result.format === "json" && result.value !== undefined) {
    try {
      const text = redactHarBody(JSON.stringify(result.value), false, secrets);
      return text === undefined ? result : { ...result, value: JSON.parse(text) as unknown };
    } catch {
      return result;
    }
  }
  return result;
}

function bytesOf(entry: NetworkEntry): Uint8Array | undefined {
  if (entry.rawBody !== undefined) return fromBase64(entry.rawBody);
  if (entry.body !== undefined) return new TextEncoder().encode(entry.body);
  return undefined;
}

function base64Of(entry: NetworkEntry, bytes: Uint8Array): string {
  if (entry.rawBody !== undefined) return entry.rawBody;
  return decodeWireBytes(bytes, { mode: "bytes" }).value as string;
}

/** The full recorded request, with what its query or body carried decoded when it is binary. */
export function detailOf(entry: NetworkEntry): Record<string, unknown> {
  const { rawBody: _raw, ...detail } = entry;
  if (detail.requestBody !== undefined)
    detail.requestBody = redactEntryBody(entry, detail.requestBody);
  if (detail.body !== undefined) detail.body = redactEntryBody(entry, detail.body);
  const decoded = decodeRequestPayload({
    url: entry.url,
    body: detail.requestBody,
    contentType: headerOf(entry.requestHeaders, "content-type"),
  });
  if (!decoded) return detail;
  const redacted = {
    ...(decoded.query
      ? {
          query: Object.fromEntries(
            Object.entries(decoded.query).map(([name, result]) => [
              name,
              redactDecodedResult(entry, result),
            ]),
          ),
        }
      : {}),
    ...(decoded.body ? { body: redactDecodedResult(entry, decoded.body) } : {}),
  };
  return { ...detail, request: { decoded: redacted } };
}

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  const hit = Object.keys(headers ?? {}).find((key) => key.toLowerCase() === name);
  return hit ? headers[hit] : undefined;
}

/** The default body: parsed JSON when it parses, else the text. */
export function textBodyOf(entry: NetworkEntry & { body: string }): unknown {
  const body = redactEntryBody(entry, entry.body);
  if (!entry.bodyTruncated) {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      // Not JSON: return the text.
    }
  }
  return {
    text: body,
    ...(entry.bodyTruncated ? { truncated: true, length: entry.bodyBytes } : {}),
  };
}

/** Response headers, capped: enough to read a content type or a block header. */
export function responseHeadersOf(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const all = Object.entries(headers ?? {});
  const kept = Object.fromEntries(
    all.slice(0, 40).map(([name, value]) => [name.toLowerCase(), String(value).slice(0, 500)]),
  );
  return all.length > 40 ? { ...kept, "x-headers-not-shown": String(all.length - 40) } : kept;
}

/** What page.network.waitFor resolves with. */
export function waitedEntry(entry: NetworkEntry): Record<string, unknown> {
  return {
    id: entry.id,
    method: entry.method,
    url: entry.url,
    type: entry.type,
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.statusText ? { statusText: entry.statusText } : {}),
    ...(entry.failed ? { failed: entry.failed } : {}),
    ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    headers: responseHeadersOf(entry.responseHeaders),
    body: bodyPreview(entry),
  };
}
