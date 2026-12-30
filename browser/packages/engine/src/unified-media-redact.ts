// Unified media redaction, DRM / protected-media detection, signed URL expiry,
// and structured fail-closed error/reason types.
//
// Re-exported from unified-media.ts so callers keep a single import surface.

import { scrubText, scrubUrl, secretKey } from "./native-browser-claw-port.js";

export const REDACTED = "[redacted]";

export type MediaStage = "discover" | "select" | "inspect" | "save" | "download";

export type MediaKind =
  "video" | "audio" | "image" | "canvas" | "hls" | "dash" | "file" | "download";

export type MediaUnavailableReason =
  | "protected_media"
  | "drm_protected"
  | "blob_unavailable"
  | "cross_origin_restricted"
  | "signed_url_expired"
  | "stale_handle"
  | "scope_mismatch"
  | "download_not_supported"
  | "not_found"
  | "too_large"
  | "fetch_failed"
  | "invalid_input"
  | "unsupported_format";

export interface MediaScope {
  owner: string;
  sessionId: string;
  tabId: number;
  origin: string;
}

export interface MediaCapabilities {
  canInspect: boolean;
  canSave: boolean;
  canDownload: boolean;
}

export interface MediaProtectionStatus {
  protected: boolean;
  reason?: "drm_protected" | "protected_media";
  signal?: string;
}

export interface MediaErrorJSON {
  error: true;
  code: MediaUnavailableReason;
  stage: MediaStage;
  message: string;
  handleId?: string;
  details?: Record<string, unknown>;
}

export class MediaError extends Error {
  readonly code: MediaUnavailableReason;
  readonly stage: MediaStage;
  readonly handleId?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MediaUnavailableReason,
    stage: MediaStage,
    message: string,
    options: { handleId?: string; details?: Record<string, unknown> } = {},
  ) {
    super(redactMediaText(`${code.toUpperCase()}: ${message}`));
    this.name = "MediaError";
    this.code = code;
    this.stage = stage;
    if (options.handleId !== undefined) this.handleId = options.handleId;
    if (options.details !== undefined) {
      this.details = redactMediaValue(options.details);
    }
  }

  toJSON(): MediaErrorJSON {
    return {
      error: true,
      code: this.code,
      stage: this.stage,
      message: this.message,
      ...(this.handleId !== undefined ? { handleId: this.handleId } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

// ---------- Secret & Credential Redaction ----------

const SIGNED_QUERY_KEYS = new Set([
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-algorithm",
  "x-amz-signedheaders",
  "x-goog-signature",
  "x-goog-credential",
  "x-goog-security-token",
  "googleaccessid",
  "signature",
  "policy",
  "key-pair-id",
  "expires",
  "sig",
  "sv",
  "se",
  "sp",
  "sr",
  "st",
  "hdnts",
  "hdnea",
  "wmsauthsign",
  "md5",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "authorization",
  "bearer",
  "jwt",
  "cookie",
  "session",
  "session_id",
  "sessionid",
  "sid",
  "key",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "pwd",
  "credential",
  "code",
  "state",
  "otp",
]);

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-amz-security-token",
  "x-goog-security-token",
  "x-csrf-token",
  "x-xsrf-token",
]);

function isSignedQueryParam(key: string): boolean {
  const lower = key.toLowerCase();
  if (SIGNED_QUERY_KEYS.has(lower)) return true;
  if (secretKey(key)) return true;
  return /^(x-amz-|x-goog-)(signature|credential|security-token|token)$/i.test(lower);
}

/** Redacts signed-URL query params, bearer tokens, auth/cookie snippets, and credentials from text. */
export function redactMediaText(text: string): string {
  let out = scrubText(String(text ?? ""));
  // Redact inline HTTP URLs containing signed query params
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactMediaUrl(match));
  // Redact inline header values
  out = out.replace(
    /\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n,;"]+/gi,
    (_m, name: string) => `${name}: ${REDACTED}`,
  );
  // Redact any remaining signed query key=value pairs in fragments or raw strings
  out = out.replace(
    /([?&;\s]|^)(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|GoogleAccessId|Key-Pair-Id|Signature|Policy|hdnts|hdnea|wmsAuthSign|set-cookie|cookie)=([^&;\s"'<>]+)/gi,
    (_m, lead: string, key: string) => `${lead}${key}=${REDACTED}`,
  );
  return out;
}

/** Redacts signed URL query params, credentials, and fragments from a URL string. */
export function redactMediaUrl(url: string): string {
  const raw = String(url ?? "");
  if (!raw) return "";
  if (raw.startsWith("data:")) return "data:";
  if (raw.startsWith("blob:")) {
    // Keep blob origin/prefix but never leak trailing tokens/fragments
    return raw.split("#")[0]!.split("?")[0]!;
  }
  try {
    const parsed = new URL(raw);
    for (const key of [...parsed.searchParams.keys()]) {
      if (isSignedQueryParam(key)) {
        parsed.searchParams.set(key, REDACTED);
      }
    }
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    return scrubUrl(parsed.href);
  } catch {
    return scrubUrl(raw).replace(/([?&])([^=&]+)=([^&#]*)/g, (full, sep: string, key: string) =>
      isSignedQueryParam(key) ? `${sep}${key}=${REDACTED}` : full,
    );
  }
}

/** Redacts auth headers, cookies, and secret-named headers. */
export function redactMediaHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers || typeof headers !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_HEADER_KEYS.has(lower) || secretKey(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactMediaText(String(value ?? ""));
    }
  }
  return out;
}

/** Deep-redacts any object, array, or primitive before logging, returning, or serializing. */
export function redactMediaValue<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactMediaText(value) as T;
  if (!value || typeof value !== "object" || depth > 12) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactMediaValue(item, depth + 1)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (
      (lower === "url" || lower === "src" || lower === "source" || lower === "href") &&
      typeof item === "string"
    ) {
      out[key] = redactMediaUrl(item);
    } else if (lower === "headers" || lower === "requestheaders" || lower === "responseheaders") {
      out[key] =
        item && typeof item === "object" && !Array.isArray(item)
          ? redactMediaHeaders(item as Record<string, string>)
          : REDACTED;
    } else if (
      (SENSITIVE_HEADER_KEYS.has(lower) || secretKey(key)) &&
      item !== null &&
      item !== undefined &&
      typeof item !== "object"
    ) {
      out[key] = REDACTED;
    } else {
      out[key] = redactMediaValue(item, depth + 1);
    }
  }
  return out as T;
}

// ---------- Signed URL Expiry Check ----------

/** Returns true if a URL carries an explicit expiry timestamp in the past. */
export function isSignedUrlExpired(url: string, nowMs: number = Date.now()): boolean {
  try {
    const parsed = new URL(url);
    // Unix epoch seconds: Expires (CloudFront/GCS/S3 v2)
    const expiresParam = parsed.searchParams.get("Expires") ?? parsed.searchParams.get("expires");
    if (expiresParam) {
      const epochSec = Number(expiresParam);
      if (Number.isFinite(epochSec) && epochSec > 0 && epochSec * 1000 <= nowMs) {
        return true;
      }
    }
    // ISO-8601 expiry: se (Azure SAS)
    const se = parsed.searchParams.get("se");
    if (se) {
      const parsedMs = Date.parse(se);
      if (Number.isFinite(parsedMs) && parsedMs <= nowMs) return true;
    }
    // S3 SigV4: X-Amz-Date + X-Amz-Expires
    const amzDate = parsed.searchParams.get("X-Amz-Date");
    const amzExpires = parsed.searchParams.get("X-Amz-Expires");
    if (amzDate && amzExpires) {
      const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(amzDate);
      const ttlSec = Number(amzExpires);
      if (m && Number.isFinite(ttlSec) && ttlSec > 0) {
        const startMs = Date.UTC(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          Number(m[4]),
          Number(m[5]),
          Number(m[6]),
        );
        if (startMs + ttlSec * 1000 <= nowMs) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// ---------- Protected Media / DRM Detection (No Bypass) ----------

const DRM_SYSTEM_RE =
  /(widevine|fairplay|playready|clearkey|com\.widevine\.alpha|com\.apple\.fps|com\.microsoft\.playready|org\.w3\.clearkey)/i;

/** Detects DRM / EME / protected stream markers. Never attempts bypass. */
export function detectProtectedMedia(input: {
  encrypted?: boolean | undefined;
  hasMediaKeys?: boolean | undefined;
  drmSystem?: string | undefined;
  manifestText?: string | undefined;
  protected?: boolean | undefined;
  keySystem?: string | undefined;
}): MediaProtectionStatus {
  if (input.hasMediaKeys) {
    return { protected: true, reason: "drm_protected", signal: "eme_media_keys" };
  }
  if (input.encrypted) {
    return { protected: true, reason: "drm_protected", signal: "eme_encrypted_event" };
  }
  const sys = input.drmSystem ?? input.keySystem;
  if (sys && DRM_SYSTEM_RE.test(sys)) {
    return { protected: true, reason: "drm_protected", signal: `drm_system:${sys.slice(0, 64)}` };
  }
  if (input.manifestText) {
    const text = input.manifestText;
    if (/#EXT-X-SESSION-KEY:/i.test(text)) {
      return { protected: true, reason: "drm_protected", signal: "hls_session_key" };
    }
    const keyMatch = /#EXT-X-KEY:[^\r\n]*METHOD=([^,\r\n]+)/i.exec(text);
    if (keyMatch && keyMatch[1] && keyMatch[1].trim().toUpperCase() !== "NONE") {
      return {
        protected: true,
        reason: "drm_protected",
        signal: `hls_key_method:${keyMatch[1].trim().toUpperCase().slice(0, 32)}`,
      };
    }
    if (/<ContentProtection\b/i.test(text)) {
      return { protected: true, reason: "drm_protected", signal: "dash_content_protection" };
    }
  }
  if (input.protected) {
    return { protected: true, reason: "protected_media", signal: "protected_flag" };
  }
  return { protected: false };
}

// ---------- Scope Helpers ----------

function normalizeOrigin(origin: string): string {
  const raw = String(origin ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).origin;
  } catch {
    return raw.toLowerCase();
  }
}

export function normalizeScope(scope: MediaScope): MediaScope {
  if (!scope || !scope.owner || !scope.sessionId || !Number.isFinite(scope.tabId)) {
    throw new MediaError(
      "invalid_input",
      "discover",
      "media scope requires owner, sessionId, tabId, and origin",
    );
  }
  return {
    owner: String(scope.owner),
    sessionId: String(scope.sessionId),
    tabId: Number(scope.tabId),
    origin: normalizeOrigin(scope.origin),
  };
}

export function scopesMatch(a: MediaScope, b: MediaScope): boolean {
  return (
    a.owner === b.owner &&
    a.sessionId === b.sessionId &&
    a.tabId === b.tabId &&
    normalizeOrigin(a.origin) === normalizeOrigin(b.origin)
  );
}
