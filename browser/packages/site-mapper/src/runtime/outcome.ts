// Reading a response for what it is: a success, a fetch failure in the page, a refusal below
// HTTP, a DNS miss, or data plus the notes of the transport that finally answered.

import { isRateLimited } from "./limits.js";
import type { RuntimeResponse } from "./request.js";

export function isOk(response: RuntimeResponse): boolean {
  return (
    response.status >= 200 &&
    response.status < 300 &&
    !isRateLimited(response) &&
    !softErrorReason(response)
  );
}

const NON_DATA_KEYS = new Set([
  "error",
  "errors",
  "errormessage",
  "error_message",
  "ok",
  "success",
  "status",
  "message",
  "reason",
  "code",
  "notes",
]);

function hasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return value !== null && value !== undefined && value !== "";
}

/** Whether a parsed body carries anything besides refusal markers. */
function carriesData(record: Record<string, unknown>): boolean {
  return Object.entries(record).some(
    ([key, value]) =>
      !NON_DATA_KEYS.has(key.toLowerCase()) && value !== null && value !== undefined,
  );
}

function messageOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = record.message ?? record.error ?? record.detail;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return undefined;
}

function flagRefusal(record: Record<string, unknown>): string | undefined {
  if (record.ok === false) return "ok: false";
  if (record.success === false) return "success: false";
  return undefined;
}

function errorsRefusal(record: Record<string, unknown>, hasData: boolean): string | undefined {
  if (hasData || !hasEntries(record.errors)) return undefined;
  const first = Array.isArray(record.errors) ? record.errors[0] : record.errors;
  return `errors: ${messageOf(first) ?? "an error"}`;
}

function fieldRefusal(record: Record<string, unknown>): string | undefined {
  if (carriesData(record)) return undefined;
  for (const name of ["error", "errorMessage"] as const) {
    if (hasEntries(record[name])) return `${name}: ${messageOf(record[name]) ?? "an error"}`;
  }
  const status = record.status;
  if (typeof status === "string" && /^(error|failed|failure)$/i.test(status.trim()))
    return `status: ${status.trim()}`;
  return undefined;
}

/** A JSON body in a 2xx answer that is an error payload, not data. Partial GraphQL data
 * (`data` beside `errors`) is data: its errors are the caller's to read, not a refusal. */
function jsonSoftError(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const data = record.data;
  const hasData = data !== null && data !== undefined && !(Array.isArray(data) && !data.length);
  const refusal = flagRefusal(record) ?? errorsRefusal(record, hasData) ?? fieldRefusal(record);
  return refusal ? `the response carries ${refusal}`.slice(0, 200) : undefined;
}

const LOGIN_PATH = /\/(log[-_]?in|sign[-_]?in|sign[-_]?up|auth|sso)(\/|$|\?)/i;
const LOGIN_FORM = /type=["']password["']|name=["']password["']|sign (in|on) to|please log in/i;

function pathOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/** The recorded successful body wins over URL heuristics. */
export function expectsStructuredResponse(
  responses: Record<string, { mime: string }>,
): boolean | undefined {
  const mimes = Object.entries(responses)
    .filter(([status, response]) => /^2(?:\d\d|xx)$/i.test(status) && response.mime)
    .map(([, response]) => response.mime);
  if (!mimes.length) return undefined;
  return mimes.every((mime) => /(?:\/|\+)json(?:\s*;|$)/i.test(mime));
}

const PASSWORD_FIELD =
  /<input\b(?:[^>"']|"[^"]*"|'[^']*')*?\s+type\s*=\s*(?:"password"|'password'|password(?=[\s/>]))/i;
const OTP_FIELD =
  /<input\b(?:[^>"']|"[^"]*"|'[^']*')*?\b(?:autocomplete\s*=\s*["']?one-time-code|name\s*=\s*["']?(?:otp|one[-_]?time[-_]?code|verification[-_]?code|passcode)\b)/i;
const HTML_DOCUMENT =
  /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b|form\b|main\b|div\b|section\b)/i;

function htmlResponse(response: RuntimeResponse, text: string): boolean {
  const type = Object.entries(response.headers ?? {}).find(
    ([name]) => name.toLowerCase() === "content-type",
  )?.[1];
  if (typeof type === "string" && /text\/html/i.test(type)) return true;
  return HTML_DOCUMENT.test(text);
}

function loginMarker(text: string): boolean {
  return LOGIN_FORM.test(text) || PASSWORD_FIELD.test(text) || OTP_FIELD.test(text);
}

function htmlSignInForm(text: string): boolean {
  return [...text.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form\s*>/gi)].some((form) =>
    loginMarker(form[1] ?? ""),
  );
}

function structuredHtmlError(
  response: RuntimeResponse,
  text: string,
  path: string | undefined,
): string | undefined {
  if (response.expectsStructured === true && htmlResponse(response, text))
    return loginMarker(text)
      ? `the call returned an HTML sign-in form instead of structured data with HTTP ${response.status}`
      : `the call returned an unexpected HTML page instead of the recorded structured data with HTTP ${response.status}`;
  const structured =
    response.expectsStructured ?? Boolean(path && /\/(?:api|graphql)(?:\/|$)/i.test(path));
  if (structured && htmlSignInForm(text))
    return `the call returned an HTML sign-in form instead of structured data with HTTP ${response.status}`;
  return undefined;
}

/** A login wall served with 200: redirected to sign-in or an HTML document where data was expected. */
function loginWallSoftError(response: RuntimeResponse): string | undefined {
  if (response.json !== undefined) return undefined;
  const path = pathOf(response.url);
  const text = (response.text ?? "").replace(
    /<!--[\s\S]*?-->|<(script|style|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    "",
  );
  if (path && LOGIN_PATH.test(path) && loginMarker(text))
    return `the call landed on the sign-in page at ${path} with HTTP ${response.status}`;
  return structuredHtmlError(response, text, path);
}

/**
 * Why a 2xx answer is really an error wrapped in 200 (a JSON error payload, a GraphQL errors-only
 * body, or a login redirect the transport followed), or undefined when it is data. Error markers
 * beside real data fields are the caller's data, never a soft error.
 */
export function softErrorReason(response: RuntimeResponse): string | undefined {
  if (response.status < 200 || response.status >= 300) return undefined;
  return jsonSoftError(response.json) ?? loginWallSoftError(response);
}

/** A request that failed before the site answered: a fetch error in the page, not an HTTP status. */
export function isFetchFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Failed to fetch|NetworkError|Load failed|fetch failed|TypeError: fetch/i.test(message);
}

/** A request that failed below HTTP (reset, TLS refusal, timeout): a browser may still get in. */
export function isNetworkRefusal(error: unknown): boolean {
  const text =
    String((error as { cause?: { code?: string } })?.cause?.code ?? "") + " " + String(error);
  return /ECONNRESET|EPROTO|ERR_SSL|UND_ERR_SOCKET|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|TimeoutError|aborted|fetch failed|socket hang up|other side closed/i.test(
    text,
  );
}

/** The name did not resolve: no browser can reach it either. */
export function isDnsFailure(error: unknown): boolean {
  const text =
    String((error as { cause?: { code?: string } })?.cause?.code ?? "") + " " + String(error);
  return /ENOTFOUND|EAI_AGAIN|ENOENT/i.test(text);
}

/**
 * The operation's data, with the response's notes when it had to take another transport.
 * An object keeps its shape and gains `notes`; a list or plain value is wrapped as
 * `{data, notes}` so a fallback is never silent just because the answer is not an object.
 */
export function withNotes(response: RuntimeResponse): unknown {
  const value = response.json ?? response.text;
  if (!response.notes?.length) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const existing = (value as { notes?: unknown }).notes;
    return {
      ...value,
      notes: [...(Array.isArray(existing) ? existing : []), ...response.notes],
    };
  }
  return { data: value, notes: [...response.notes] };
}
