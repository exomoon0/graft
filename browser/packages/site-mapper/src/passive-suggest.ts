// Opt-in, anonymous-only passive read-API suggester evaluated on session close.
// Strictly drops any session touching cookies, auth/secret headers, passwords, or soft-failure
// envelopes (such as `{"ok": false}`). Only proposes reusable read-only JSON GET operations
// with `provenance: "auto"` when a slot-safe typed parameter (>= 3 chars) reaches a first-party
// JSON response. Never stores raw typed values.

import { isSessionSecretHeader } from "./session-headers.js";
import { softErrorReason } from "./runtime/outcome.js";
import { SECRET_QUERY_PARAM } from "./request-words.js";

export interface PassiveExchange {
  method: string;
  url: string;
  status: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  json?: unknown;
}

export interface PassiveSessionInput {
  /** Page origin for first-party matching (e.g. `https://example.com`). */
  origin: string;
  /** User-typed parameter strings captured during the session. */
  typedParams: readonly string[];
  /** Passive network exchanges recorded during the session. */
  exchanges: readonly PassiveExchange[];
  /** Explicit session-hygiene flags from the caller. */
  hasCookies?: boolean;
  authenticated?: boolean;
  touchedPassword?: boolean;
}

export interface PassiveSuggestOptions {
  /** Strictly opt-in: must be `true` to analyze and emit suggestions. */
  enabled?: boolean;
}

export type PassiveDropReason =
  | "disabled"
  | "invalid_origin"
  | "session_has_cookies"
  | "session_not_anonymous"
  | "session_touched_password"
  | "session_has_secret_header"
  | "session_has_soft_failure";

export interface PassiveReadApiSuggestion {
  id: string;
  provenance: "auto";
  method: "GET";
  origin: string;
  path: string;
  paramName: string;
  paramIn: "query" | "path";
  sampleParamLength: number;
  contentType: string;
  responseKeys: string[];
}

export interface PassiveSuggestResult {
  enabled: boolean;
  suggestions: PassiveReadApiSuggestion[];
  droppedReason?: PassiveDropReason;
}

const PASSWORD_FIELD_RE = /\b(?:password|passwd|passcode|pwd|otp|one[-_]?time[-_]?code|pin)\b/i;
const EXTRA_SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-access-token",
  "x-session-token",
]);
const SLOT_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{1,62}[A-Za-z0-9]$/;

function parseOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function headerValue(headers: Record<string, string> | undefined, target: string): string {
  if (!headers) return "";
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return "";
}

function hasCookieHeader(exchange: PassiveExchange): boolean {
  for (const headers of [exchange.requestHeaders, exchange.responseHeaders]) {
    if (!headers) continue;
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      if ((lower === "cookie" || lower === "set-cookie") && value.trim() !== "") return true;
    }
  }
  return false;
}

function hasSecretHeader(exchange: PassiveExchange): boolean {
  for (const headers of [exchange.requestHeaders, exchange.responseHeaders]) {
    if (!headers) continue;
    for (const [key, value] of Object.entries(headers)) {
      if (value.trim() === "") continue;
      const lower = key.toLowerCase();
      if (lower === "cookie" || lower === "set-cookie") continue;
      if (EXTRA_SECRET_HEADERS.has(lower) || isSessionSecretHeader(key)) return true;
    }
  }
  return false;
}

function touchesPassword(exchange: PassiveExchange): boolean {
  if (exchange.requestBody && PASSWORD_FIELD_RE.test(exchange.requestBody)) return true;
  try {
    const parsed = new URL(exchange.url);
    for (const key of parsed.searchParams.keys()) {
      if (PASSWORD_FIELD_RE.test(key)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isSoftFailure(exchange: PassiveExchange): boolean {
  if (exchange.json === undefined) return false;
  return (
    softErrorReason({
      status: exchange.status,
      headers: exchange.responseHeaders ?? {},
      json: exchange.json,
      url: exchange.url,
    }) !== undefined
  );
}

function checkSessionHygiene(input: PassiveSessionInput): PassiveDropReason | undefined {
  if (input.hasCookies) return "session_has_cookies";
  if (input.authenticated) return "session_not_anonymous";
  if (input.touchedPassword) return "session_touched_password";
  for (const exchange of input.exchanges) {
    if (hasCookieHeader(exchange)) return "session_has_cookies";
    if (hasSecretHeader(exchange)) return "session_has_secret_header";
    if (touchesPassword(exchange)) return "session_touched_password";
    if (isSoftFailure(exchange)) return "session_has_soft_failure";
  }
  return undefined;
}

function slotSafeParams(rawParams: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawParams) {
    const trimmed = raw.trim();
    if (trimmed.length < 3 || trimmed.length > 64) continue;
    if (!SLOT_SAFE_RE.test(trimmed)) continue;
    if (trimmed.includes("..")) continue;
    if (PASSWORD_FIELD_RE.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function responseKeysOf(json: unknown): string[] {
  if (Array.isArray(json)) {
    const first = json[0];
    return first && typeof first === "object" && !Array.isArray(first)
      ? Object.keys(first as Record<string, unknown>).slice(0, 20)
      : [];
  }
  if (json && typeof json === "object") {
    return Object.keys(json as Record<string, unknown>).slice(0, 20);
  }
  return [];
}

function makeSuggestionId(path: string, paramName: string): string {
  const slug =
    path
      .replace(/^\/+|\/+$/g, "")
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase() || "root";
  const param = paramName.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase();
  return `auto_get_${slug}_by_${param}`;
}

function findMatchingParam(
  url: URL,
  safeParams: readonly string[],
  serializedJsonLower: string,
):
  | { paramName: string; paramIn: "query" | "path"; pathTemplate: string; valueLength: number }
  | undefined {
  for (const [name, value] of url.searchParams.entries()) {
    if (SECRET_QUERY_PARAM.test(name) || PASSWORD_FIELD_RE.test(name)) continue;
    const lowerVal = value.trim().toLowerCase();
    if (lowerVal.length < 3) continue;
    const typed = safeParams.find((p) => p.toLowerCase() === lowerVal);
    if (typed && serializedJsonLower.includes(lowerVal)) {
      return {
        paramName: name,
        paramIn: "query",
        pathTemplate: url.pathname,
        valueLength: typed.length,
      };
    }
  }
  const segments = url.pathname.split("/");
  for (let i = 0; i < segments.length; i++) {
    const decoded = decodeURIComponent(segments[i] ?? "").trim();
    const lowerSeg = decoded.toLowerCase();
    if (lowerSeg.length < 3) continue;
    const typed = safeParams.find((p) => p.toLowerCase() === lowerSeg);
    if (typed && serializedJsonLower.includes(lowerSeg)) {
      const templated = segments.slice();
      templated[i] = "{id}";
      return {
        paramName: "id",
        paramIn: "path",
        pathTemplate: templated.join("/"),
        valueLength: typed.length,
      };
    }
  }
  return undefined;
}

function suggestForExchange(
  exchange: PassiveExchange,
  firstPartyOrigin: string,
  safeParams: readonly string[],
): PassiveReadApiSuggestion | undefined {
  if (exchange.method.toUpperCase() !== "GET") return undefined;
  if (exchange.status < 200 || exchange.status >= 300 || exchange.json === undefined) {
    return undefined;
  }
  const contentType = headerValue(exchange.responseHeaders, "content-type");
  if (!/(?:\/|\+)json(?:\s*;|$)/i.test(contentType)) return undefined;
  let url: URL;
  try {
    url = new URL(exchange.url);
  } catch {
    return undefined;
  }
  if (url.origin !== firstPartyOrigin) return undefined;

  const serializedLower = JSON.stringify(exchange.json).toLowerCase();
  const match = findMatchingParam(url, safeParams, serializedLower);
  if (!match) return undefined;

  return {
    id: makeSuggestionId(match.pathTemplate, match.paramName),
    provenance: "auto",
    method: "GET",
    origin: url.origin,
    path: match.pathTemplate,
    paramName: match.paramName,
    paramIn: match.paramIn,
    sampleParamLength: match.valueLength,
    contentType: contentType.split(";")[0]?.trim() || "application/json",
    responseKeys: responseKeysOf(exchange.json),
  };
}

/**
 * Evaluate a closed session and propose reusable anonymous read-only JSON GET operations.
 * Returns immediately with `droppedReason: "disabled"` unless `options.enabled === true`.
 */
export function suggestPassiveReadApis(
  input: PassiveSessionInput,
  options: PassiveSuggestOptions = {},
): PassiveSuggestResult {
  if (options.enabled !== true) {
    return { enabled: false, suggestions: [], droppedReason: "disabled" };
  }
  const firstPartyOrigin = parseOrigin(input.origin);
  if (!firstPartyOrigin) {
    return { enabled: true, suggestions: [], droppedReason: "invalid_origin" };
  }
  const drop = checkSessionHygiene(input);
  if (drop) return { enabled: true, suggestions: [], droppedReason: drop };

  const safeParams = slotSafeParams(input.typedParams);
  if (!safeParams.length) return { enabled: true, suggestions: [] };

  const seen = new Set<string>();
  const suggestions: PassiveReadApiSuggestion[] = [];
  for (const exchange of input.exchanges) {
    const suggestion = suggestForExchange(exchange, firstPartyOrigin, safeParams);
    if (!suggestion) continue;
    const dedupeKey = `${suggestion.origin}|${suggestion.path}|${suggestion.paramIn}|${suggestion.paramName}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    suggestions.push(suggestion);
  }
  return { enabled: true, suggestions };
}
