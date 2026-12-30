// Unified media lifecycle contract for Graft:
// Discovery -> Select -> Inspect -> Save -> Download
//
// Enforces:
// - Stable scoped handles bound to (owner, sessionId, tabId, origin, epoch)
// - Fail-closed structured errors with explicit unavailable reasons
// - Secret / signed-URL / auth-header / cookie redaction across outputs, logs, and errors
// - Strict refusal of protected / DRM / EME media (no bypasses)
// - Full backward compatibility with page.media(), page.media.inspect(), saveMedia(), and page.downloads

import { scrubText, scrubUrl, secretKey } from "./native-browser-claw-port.js";
import type { ParsedManifest, MediaMaster, MediaPlaylist } from "./media-manifest.js";
import type { TrackedDownload, DownloadState } from "./native-browser-downloads.js";
import { checkDownloadContent, type DownloadExpect } from "./portal-download.js";

export const REDACTED = "[redacted]";

export type MediaStage = "discover" | "select" | "inspect" | "save" | "download";

export type MediaKind =
  | "video"
  | "audio"
  | "image"
  | "canvas"
  | "hls"
  | "dash"
  | "file"
  | "download";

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
    return scrubUrl(raw).replace(
      /([?&])([^=&]+)=([^&#]*)/g,
      (full, sep: string, key: string) => (isSignedQueryParam(key) ? `${sep}${key}=${REDACTED}` : full),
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
    const expiresParam =
      parsed.searchParams.get("Expires") ?? parsed.searchParams.get("expires");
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

// ---------- Scoped Handles ----------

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

export interface UnifiedMediaItem {
  handleId: string;
  kind: MediaKind;
  label?: string;
  /** Redacted URL safe for logs, diagnostics, and API responses. */
  url?: string;
  mime?: string;
  width?: number;
  height?: number;
  duration?: number | null;
  currentTime?: number;
  playing?: boolean;
  paused?: boolean;
  ended?: boolean;
  muted?: boolean;
  volume?: number;
  live?: boolean;
  segments?: number;
  variants?: number;
  bytes?: number;
  downloadState?: DownloadState;
  available: boolean;
  unavailableReason?: MediaUnavailableReason;
  protected: boolean;
  protectionSignal?: string;
  capabilities: MediaCapabilities;
  frame?: string;
}

export interface MediaHandle {
  id: string;
  scope: MediaScope;
  epoch: number;
  createdAt: number;
  item: UnifiedMediaItem;
}

interface InternalHandleRecord {
  handle: MediaHandle;
  /** Raw URL kept strictly in-memory for authorized save/download operations; never serialized. */
  rawUrl?: string;
  /** Raw headers kept strictly in-memory for authorized fetches; never serialized. */
  rawHeaders?: Record<string, string>;
  blobRevoked?: boolean;
  crossOriginTainted?: boolean;
  manifestText?: string;
}

export interface MediaSelectFilter {
  handleId?: string;
  kind?: MediaKind;
  label?: string;
  url?: string;
  playing?: boolean;
  availableOnly?: boolean;
  minHeight?: number;
  minWidth?: number;
}

export interface MediaSaveOptions {
  name?: string;
  folder?: string;
  expect?: DownloadExpect;
  maxBytes?: number;
}

export interface MediaSaveReceipt {
  handleId: string;
  saved: string;
  url: string;
  mime?: string;
  bytes: number;
}

export interface MediaDownloadOptions {
  filename?: string;
  downloadPath?: string;
  timeoutMs?: number;
}

export interface MediaDownloadReceipt {
  handleId: string;
  downloadId?: number;
  guid?: string;
  state: DownloadState;
  url: string;
  filename?: string;
  bytesReceived: number;
  totalBytes: number;
}

export interface MediaDiscoveryInput {
  elements?: Array<{
    kind: "video" | "audio" | "image" | "canvas";
    src?: string;
    label?: string;
    mime?: string;
    width?: number;
    height?: number;
    duration?: number | null;
    currentTime?: number;
    playing?: boolean;
    paused?: boolean;
    ended?: boolean;
    muted?: boolean;
    volume?: number;
    encrypted?: boolean;
    hasMediaKeys?: boolean;
    drmSystem?: string;
    protected?: boolean;
    blobRevoked?: boolean;
    crossOriginTainted?: boolean;
    frame?: string;
    headers?: Record<string, string>;
  }>;
  manifests?: Array<{
    url: string;
    kind?: "hls" | "dash";
    parsed?: ParsedManifest;
    manifestText?: string;
    headers?: Record<string, string>;
    httpStatus?: number;
  }>;
  downloads?: TrackedDownload[];
  nowMs?: number;
}

export interface MediaDiscoveryResult {
  scope: MediaScope;
  epoch: number;
  items: UnifiedMediaItem[];
  handles: string[];
  unavailable: Array<{ handleId: string; kind: MediaKind; reason: MediaUnavailableReason }>;
  diagnostics: {
    redacted: true;
    totalDiscovered: number;
    availableCount: number;
    unavailableCount: number;
    protectedCount: number;
  };
}

export interface MediaLifecycleAdapters {
  fetchBytes?: (
    url: string,
    headers: Record<string, string>,
  ) => Promise<{ ok: boolean; status: number; bytes: Uint8Array; contentType?: string }>;
  saveArtifact?: (args: {
    name: string;
    bytes: Uint8Array;
    mime?: string;
  }) => Promise<{ saved: string }>;
  startDownload?: (args: {
    url: string;
    filename?: string;
    downloadPath?: string;
    timeoutMs?: number;
  }) => Promise<{
    downloadId?: number;
    guid?: string;
    state: DownloadState;
    filename?: string;
    bytesReceived: number;
    totalBytes: number;
  }>;
  now?: () => number;
}

function buildHandleId(scope: MediaScope, epoch: number, seq: number): string {
  const cleanOrigin = scope.origin.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "origin";
  return `mh_${scope.tabId}_e${epoch}_${seq}_${cleanOrigin}`;
}

export class MediaHandleRegistry {
  private readonly records = new Map<string, InternalHandleRecord>();
  private readonly tabEpochs = new Map<number, number>();
  private seq = 0;

  constructor(private readonly maxHandles = 512) {}

  epochOf(tabId: number): number {
    return this.tabEpochs.get(tabId) ?? 1;
  }

  /** Invalidates all handles for a tab (e.g., on navigation or detach). */
  invalidateTab(tabId: number): number {
    const next = this.epochOf(tabId) + 1;
    this.tabEpochs.set(tabId, next);
    for (const [id, rec] of this.records) {
      if (rec.handle.scope.tabId === tabId) this.records.delete(id);
    }
    return next;
  }

  /** Invalidates handles matching an exact scope. */
  invalidateScope(scope: MediaScope): void {
    const normalized = normalizeScope(scope);
    for (const [id, rec] of this.records) {
      if (scopesMatch(rec.handle.scope, normalized)) {
        this.records.delete(id);
      }
    }
  }

  mint(
    scope: MediaScope,
    item: Omit<UnifiedMediaItem, "handleId">,
    privateData: {
      rawUrl?: string;
      rawHeaders?: Record<string, string>;
      blobRevoked?: boolean;
      crossOriginTainted?: boolean;
      manifestText?: string;
    } = {},
    createdAt: number = Date.now(),
  ): MediaHandle {
    const normalized = normalizeScope(scope);
    const epoch = this.epochOf(normalized.tabId);
    const id = buildHandleId(normalized, epoch, ++this.seq);
    const fullItem: UnifiedMediaItem = {
      ...item,
      handleId: id,
      ...(item.url ? { url: redactMediaUrl(item.url) } : {}),
      ...(item.label ? { label: redactMediaText(item.label) } : {}),
      ...(item.frame ? { frame: redactMediaUrl(item.frame) } : {}),
    };
    const handle: MediaHandle = {
      id,
      scope: normalized,
      epoch,
      createdAt,
      item: fullItem,
    };
    this.records.set(id, {
      handle,
      ...(privateData.rawUrl !== undefined ? { rawUrl: privateData.rawUrl } : {}),
      ...(privateData.rawHeaders !== undefined ? { rawHeaders: privateData.rawHeaders } : {}),
      ...(privateData.blobRevoked !== undefined ? { blobRevoked: privateData.blobRevoked } : {}),
      ...(privateData.crossOriginTainted !== undefined
        ? { crossOriginTainted: privateData.crossOriginTainted }
        : {}),
      ...(privateData.manifestText !== undefined ? { manifestText: privateData.manifestText } : {}),
    });
    while (this.records.size > this.maxHandles) {
      const oldest = this.records.keys().next().value;
      if (oldest !== undefined) this.records.delete(oldest);
      else break;
    }
    return handle;
  }

  resolveRecord(handleId: string, callerScope: MediaScope, stage: MediaStage): InternalHandleRecord {
    const normalized = normalizeScope(callerScope);
    const record = this.records.get(handleId);
    if (!record) {
      throw new MediaError("stale_handle", stage, `media handle ${handleId} is unknown or stale`, {
        handleId,
      });
    }
    if (!scopesMatch(record.handle.scope, normalized)) {
      throw new MediaError(
        "scope_mismatch",
        stage,
        `media handle ${handleId} does not belong to this owner/session/tab/origin`,
        { handleId },
      );
    }
    if (record.handle.epoch !== this.epochOf(normalized.tabId)) {
      throw new MediaError(
        "stale_handle",
        stage,
        `media handle ${handleId} was invalidated by navigation or detach`,
        { handleId },
      );
    }
    return record;
  }

  listByScope(scope: MediaScope): MediaHandle[] {
    const normalized = normalizeScope(scope);
    const epoch = this.epochOf(normalized.tabId);
    const out: MediaHandle[] = [];
    for (const rec of this.records.values()) {
      if (rec.handle.epoch === epoch && scopesMatch(rec.handle.scope, normalized)) {
        out.push(rec.handle);
      }
    }
    return out;
  }
}

function classifyUnavailable(input: {
  rawUrl?: string;
  protection: MediaProtectionStatus;
  blobRevoked?: boolean;
  crossOriginTainted?: boolean;
  httpStatus?: number;
  kind: MediaKind;
  nowMs: number;
}): MediaUnavailableReason | undefined {
  if (input.protection.protected) return input.protection.reason ?? "protected_media";
  if (input.blobRevoked) return "blob_unavailable";
  if (input.crossOriginTainted) return "cross_origin_restricted";
  if (input.httpStatus === 403 || input.httpStatus === 410) return "signed_url_expired";
  if (input.rawUrl && isSignedUrlExpired(input.rawUrl, input.nowMs)) return "signed_url_expired";
  if (input.httpStatus !== undefined && input.httpStatus >= 400) return "fetch_failed";
  if (!input.rawUrl && input.kind !== "canvas") return "not_found";
  return undefined;
}

function capabilitiesFor(kind: MediaKind, reason?: MediaUnavailableReason): MediaCapabilities {
  if (reason === "drm_protected" || reason === "protected_media") {
    return { canInspect: true, canSave: false, canDownload: false };
  }
  if (reason) {
    return { canInspect: true, canSave: false, canDownload: false };
  }
  if (kind === "hls" || kind === "dash") {
    // Manifests can be inspected and saved as metadata/text, but direct single-file download is not supported here.
    return { canInspect: true, canSave: true, canDownload: false };
  }
  return { canInspect: true, canSave: true, canDownload: true };
}

function safeArtifactName(
  rawUrl: string | undefined,
  mime: string | undefined,
  options: MediaSaveOptions,
): string {
  const folder = (options.folder || "media").replace(/\.\./g, "").replace(/^\/+/, "") || "media";
  if (options.name) {
    const clean = options.name.replace(/\.\./g, "").replace(/^\/+/, "");
    return `${folder}/${clean}`;
  }
  let base = "media-item";
  if (rawUrl) {
    try {
      const seg = decodeURIComponent(new URL(rawUrl).pathname.split("/").filter(Boolean).pop() || "");
      if (seg) base = seg.replace(/[^A-Za-z0-9._-]+/g, "-").slice(-80) || base;
    } catch {
      // keep default
    }
  }
  const ext = (String(mime ?? "").split("/")[1] ?? "").split(";")[0]?.split("+")[0] ?? "";
  if (ext && !base.includes(".")) {
    base += `.${ext === "jpeg" ? "jpg" : ext}`;
  }
  return `${folder}/${base}`;
}

export class UnifiedMediaLifecycle {
  readonly registry: MediaHandleRegistry;
  private readonly now: () => number;

  constructor(
    private readonly adapters: MediaLifecycleAdapters = {},
    registry?: MediaHandleRegistry,
  ) {
    this.registry = registry ?? new MediaHandleRegistry();
    this.now = adapters.now ?? Date.now;
  }

  /** Step 1: Discovery — enumerates elements, manifests, and downloads as scoped redacted handles. */
  discover(scope: MediaScope, input: MediaDiscoveryInput): MediaDiscoveryResult {
    const normalized = normalizeScope(scope);
    const nowMs = input.nowMs ?? this.now();
    const items: UnifiedMediaItem[] = [];
    const unavailable: MediaDiscoveryResult["unavailable"] = [];

    for (const el of input.elements ?? []) {
      const protection = detectProtectedMedia({
        encrypted: el.encrypted,
        hasMediaKeys: el.hasMediaKeys,
        drmSystem: el.drmSystem,
        protected: el.protected,
      });
      const reason = classifyUnavailable({
        ...(el.src !== undefined ? { rawUrl: el.src } : {}),
        protection,
        ...(el.blobRevoked !== undefined ? { blobRevoked: el.blobRevoked } : {}),
        ...(el.crossOriginTainted !== undefined
          ? { crossOriginTainted: el.crossOriginTainted }
          : {}),
        kind: el.kind,
        nowMs,
      });
      const handle = this.registry.mint(
        normalized,
        {
          kind: el.kind,
          ...(el.label ? { label: el.label } : {}),
          ...(el.src ? { url: el.src } : {}),
          ...(el.mime ? { mime: el.mime } : {}),
          ...(el.width !== undefined ? { width: el.width } : {}),
          ...(el.height !== undefined ? { height: el.height } : {}),
          ...(el.duration !== undefined ? { duration: el.duration } : {}),
          ...(el.currentTime !== undefined ? { currentTime: el.currentTime } : {}),
          ...(el.playing !== undefined ? { playing: el.playing } : {}),
          ...(el.paused !== undefined ? { paused: el.paused } : {}),
          ...(el.ended !== undefined ? { ended: el.ended } : {}),
          ...(el.muted !== undefined ? { muted: el.muted } : {}),
          ...(el.volume !== undefined ? { volume: el.volume } : {}),
          ...(el.frame ? { frame: el.frame } : {}),
          available: !reason,
          ...(reason ? { unavailableReason: reason } : {}),
          protected: protection.protected,
          ...(protection.signal ? { protectionSignal: protection.signal } : {}),
          capabilities: capabilitiesFor(el.kind, reason),
        },
        {
          ...(el.src !== undefined ? { rawUrl: el.src } : {}),
          ...(el.headers !== undefined ? { rawHeaders: el.headers } : {}),
          ...(el.blobRevoked !== undefined ? { blobRevoked: el.blobRevoked } : {}),
          ...(el.crossOriginTainted !== undefined
            ? { crossOriginTainted: el.crossOriginTainted }
            : {}),
        },
        nowMs,
      );
      items.push(handle.item);
      if (reason) unavailable.push({ handleId: handle.id, kind: el.kind, reason });
    }

    for (const mf of input.manifests ?? []) {
      const kind: MediaKind =
        mf.kind ?? (/\.mpd([?#]|$)/i.test(mf.url) ? "dash" : "hls");
      const protection = detectProtectedMedia({ manifestText: mf.manifestText });
      const reason = classifyUnavailable({
        rawUrl: mf.url,
        protection,
        ...(mf.httpStatus !== undefined ? { httpStatus: mf.httpStatus } : {}),
        kind,
        nowMs,
      });
      const masters: MediaMaster[] = mf.parsed?.masters ?? [];
      const playlists: MediaPlaylist[] = mf.parsed?.playlists ?? [];
      const variantCount = masters.reduce((sum, m) => sum + m.variants.length, 0);
      const firstPlaylist = playlists[0];
      const handle = this.registry.mint(
        normalized,
        {
          kind,
          url: mf.url,
          ...(firstPlaylist?.duration !== undefined ? { duration: firstPlaylist.duration } : {}),
          ...(firstPlaylist?.live !== undefined ? { live: firstPlaylist.live } : {}),
          ...(firstPlaylist?.segments !== undefined ? { segments: firstPlaylist.segments } : {}),
          ...(variantCount > 0 ? { variants: variantCount } : {}),
          available: !reason,
          ...(reason ? { unavailableReason: reason } : {}),
          protected: protection.protected,
          ...(protection.signal ? { protectionSignal: protection.signal } : {}),
          capabilities: capabilitiesFor(kind, reason),
        },
        {
          rawUrl: mf.url,
          ...(mf.headers !== undefined ? { rawHeaders: mf.headers } : {}),
          ...(mf.manifestText !== undefined ? { manifestText: mf.manifestText } : {}),
        },
        nowMs,
      );
      items.push(handle.item);
      if (reason) unavailable.push({ handleId: handle.id, kind, reason });
    }

    for (const dl of input.downloads ?? []) {
      const protection = detectProtectedMedia({});
      const reason = classifyUnavailable({
        rawUrl: dl.url,
        protection,
        kind: "download",
        nowMs,
      });
      const handle = this.registry.mint(
        normalized,
        {
          kind: "download",
          label: dl.suggestedFilename,
          url: dl.url,
          bytes: dl.receivedBytes || dl.totalBytes,
          downloadState: dl.state,
          available: !reason,
          ...(reason ? { unavailableReason: reason } : {}),
          protected: false,
          capabilities: capabilitiesFor("download", reason),
        },
        { rawUrl: dl.url },
        nowMs,
      );
      items.push(handle.item);
      if (reason) unavailable.push({ handleId: handle.id, kind: "download", reason });
    }

    const availableCount = items.filter((item) => item.available).length;
    const protectedCount = items.filter((item) => item.protected).length;
    return {
      scope: normalized,
      epoch: this.registry.epochOf(normalized.tabId),
      items,
      handles: items.map((item) => item.handleId),
      unavailable,
      diagnostics: {
        redacted: true,
        totalDiscovered: items.length,
        availableCount,
        unavailableCount: items.length - availableCount,
        protectedCount,
      },
    };
  }

  /** Step 2: Select — narrows handles in the caller's scope (fails closed on bad handleId). */
  select(scope: MediaScope, filter: MediaSelectFilter = {}): UnifiedMediaItem[] {
    if (filter.handleId) {
      const rec = this.registry.resolveRecord(filter.handleId, scope, "select");
      return [rec.handle.item].filter((item) => matchesFilter(item, filter));
    }
    return this.registry
      .listByScope(scope)
      .map((handle) => handle.item)
      .filter((item) => matchesFilter(item, filter));
  }

  /** Step 3: Inspect — returns a redacted descriptor for one scoped handle. */
  inspect(scope: MediaScope, handleId: string): UnifiedMediaItem {
    const rec = this.registry.resolveRecord(handleId, scope, "inspect");
    return { ...rec.handle.item };
  }

  /** Step 4: Save — enforces scope, DRM refusal, expiry, redaction, and content checks. */
  async save(
    scope: MediaScope,
    handleId: string,
    options: MediaSaveOptions = {},
  ): Promise<MediaSaveReceipt> {
    const rec = this.registry.resolveRecord(handleId, scope, "save");
    const item = rec.handle.item;
    if (item.protected) {
      throw new MediaError(
        item.unavailableReason === "drm_protected" ? "drm_protected" : "protected_media",
        "save",
        `refusing to save protected media (${item.protectionSignal ?? "drm"})`,
        { handleId },
      );
    }
    if (!item.available && item.unavailableReason) {
      throw new MediaError(
        item.unavailableReason,
        "save",
        `media is unavailable: ${item.unavailableReason}`,
        { handleId, ...(item.url ? { details: { url: item.url } } : {}) },
      );
    }
    const rawUrl = rec.rawUrl;
    if (!rawUrl) {
      throw new MediaError("not_found", "save", "no source URL for media handle", { handleId });
    }
    if (isSignedUrlExpired(rawUrl, this.now())) {
      throw new MediaError("signed_url_expired", "save", `signed URL expired for ${item.url}`, {
        handleId,
        details: { url: redactMediaUrl(rawUrl) },
      });
    }
    if (!this.adapters.fetchBytes || !this.adapters.saveArtifact) {
      throw new MediaError(
        "download_not_supported",
        "save",
        "save adapter is not configured in this environment",
        { handleId },
      );
    }
    const response = await this.adapters.fetchBytes(rawUrl, rec.rawHeaders ?? {});
    if (!response.ok) {
      if (response.status === 403 || response.status === 410) {
        throw new MediaError(
          "signed_url_expired",
          "save",
          `HTTP ${response.status} fetching ${redactMediaUrl(rawUrl)}`,
          { handleId, details: { status: response.status, url: redactMediaUrl(rawUrl) } },
        );
      }
      throw new MediaError(
        "fetch_failed",
        "save",
        `HTTP ${response.status} fetching ${redactMediaUrl(rawUrl)}`,
        { handleId, details: { status: response.status, url: redactMediaUrl(rawUrl) } },
      );
    }
    const maxBytes = options.maxBytes ?? 50_000_000;
    if (response.bytes.byteLength > maxBytes) {
      throw new MediaError(
        "too_large",
        "save",
        `media payload (${response.bytes.byteLength} bytes) exceeds limit (${maxBytes})`,
        { handleId, details: { bytes: response.bytes.byteLength, maxBytes } },
      );
    }
    if (options.expect) {
      const head = String.fromCharCode(...response.bytes.subarray(0, 64));
      const check = checkDownloadContent({
        expect: options.expect,
        contentType: response.contentType,
        head,
        bytes: response.bytes.byteLength,
        status: response.status,
      });
      if (!check.ok) {
        throw new MediaError(
          "unsupported_format",
          "save",
          check.reason ?? `expected ${options.expect}`,
          { handleId, details: { expect: options.expect, kind: check.kind } },
        );
      }
    }
    const mime = response.contentType ?? item.mime;
    const targetName = safeArtifactName(rawUrl, mime, options);
    const written = await this.adapters.saveArtifact({
      name: targetName,
      bytes: response.bytes,
      ...(mime ? { mime } : {}),
    });
    return {
      handleId,
      saved: written.saved,
      url: redactMediaUrl(rawUrl),
      ...(mime ? { mime } : {}),
      bytes: response.bytes.byteLength,
    };
  }

  /** Step 5: Download — starts/tracks a direct download; refuses DRM and streaming manifests. */
  async download(
    scope: MediaScope,
    handleId: string,
    options: MediaDownloadOptions = {},
  ): Promise<MediaDownloadReceipt> {
    const rec = this.registry.resolveRecord(handleId, scope, "download");
    const item = rec.handle.item;
    if (item.protected) {
      throw new MediaError(
        item.unavailableReason === "drm_protected" ? "drm_protected" : "protected_media",
        "download",
        `refusing to download protected media (${item.protectionSignal ?? "drm"})`,
        { handleId },
      );
    }
    if (!item.available && item.unavailableReason) {
      throw new MediaError(
        item.unavailableReason,
        "download",
        `media is unavailable: ${item.unavailableReason}`,
        { handleId, ...(item.url ? { details: { url: item.url } } : {}) },
      );
    }
    if (item.kind === "hls" || item.kind === "dash") {
      throw new MediaError(
        "download_not_supported",
        "download",
        `streaming ${item.kind.toUpperCase()} manifests cannot be directly downloaded as a single file`,
        { handleId, details: { kind: item.kind } },
      );
    }
    const rawUrl = rec.rawUrl;
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      throw new MediaError(
        "download_not_supported",
        "download",
        "only http(s) URLs support browser downloads",
        { handleId, ...(item.url ? { details: { url: item.url } } : {}) },
      );
    }
    if (isSignedUrlExpired(rawUrl, this.now())) {
      throw new MediaError(
        "signed_url_expired",
        "download",
        `signed URL expired for ${redactMediaUrl(rawUrl)}`,
        { handleId, details: { url: redactMediaUrl(rawUrl) } },
      );
    }
    if (!this.adapters.startDownload) {
      throw new MediaError(
        "download_not_supported",
        "download",
        "download adapter is not configured in this environment",
        { handleId },
      );
    }
    const started = await this.adapters.startDownload({
      url: rawUrl,
      ...(options.filename ? { filename: options.filename } : {}),
      ...(options.downloadPath ? { downloadPath: options.downloadPath } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    return {
      handleId,
      ...(started.downloadId !== undefined ? { downloadId: started.downloadId } : {}),
      ...(started.guid !== undefined ? { guid: started.guid } : {}),
      state: started.state,
      url: redactMediaUrl(rawUrl),
      ...(started.filename ? { filename: started.filename } : {}),
      bytesReceived: started.bytesReceived,
      totalBytes: started.totalBytes,
    };
  }
}

function matchesFilter(item: UnifiedMediaItem, filter: MediaSelectFilter): boolean {
  if (filter.kind && item.kind !== filter.kind) return false;
  if (filter.playing !== undefined && item.playing !== filter.playing) return false;
  if (filter.availableOnly && !item.available) return false;
  if (filter.label && !(item.label ?? "").toLowerCase().includes(filter.label.toLowerCase())) {
    return false;
  }
  if (filter.url && !(item.url ?? "").includes(filter.url)) return false;
  if (filter.minHeight !== undefined && (item.height ?? 0) < filter.minHeight) return false;
  if (filter.minWidth !== undefined && (item.width ?? 0) < filter.minWidth) return false;
  return true;
}
