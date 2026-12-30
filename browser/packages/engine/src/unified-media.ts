// Unified media lifecycle contract for Graft:
// Discovery -> Select -> Inspect -> Save -> Download
//
// Enforces:
// - Stable scoped handles bound to (owner, sessionId, tabId, origin, epoch)
// - Fail-closed structured errors with explicit unavailable reasons
// - Secret / signed-URL / auth-header / cookie redaction across outputs, logs, and errors
// - Strict refusal of protected / DRM / EME media (no bypasses)
// - Full backward compatibility with page.media(), page.media.inspect(), saveMedia(), and page.downloads

import type { ParsedManifest, MediaMaster, MediaPlaylist } from "./media-manifest.js";
import type { TrackedDownload, DownloadState } from "./native-browser-downloads.js";
import { checkDownloadContent, type DownloadExpect } from "./portal-download.js";
import {
  MediaError,
  detectProtectedMedia,
  isSignedUrlExpired,
  normalizeScope,
  scopesMatch,
  redactMediaText,
  redactMediaUrl,
  type MediaCapabilities,
  type MediaKind,
  type MediaProtectionStatus,
  type MediaStage,
  type MediaUnavailableReason,
} from "./unified-media-redact.js";

export {
  REDACTED,
  MediaError,
  detectProtectedMedia,
  isSignedUrlExpired,
  normalizeScope,
  scopesMatch,
  redactMediaHeaders,
  redactMediaText,
  redactMediaUrl,
  redactMediaValue,
  type MediaCapabilities,
  type MediaErrorJSON,
  type MediaKind,
  type MediaProtectionStatus,
  type MediaScope,
  type MediaStage,
  type MediaUnavailableReason,
} from "./unified-media-redact.js";
import type { MediaScope } from "./unified-media-redact.js";

// ---------- Scoped Handles ----------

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

  resolveRecord(
    handleId: string,
    callerScope: MediaScope,
    stage: MediaStage,
  ): InternalHandleRecord {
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
      const seg = decodeURIComponent(
        new URL(rawUrl).pathname.split("/").filter(Boolean).pop() || "",
      );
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
      const kind: MediaKind = mf.kind ?? (/\.mpd([?#]|$)/i.test(mf.url) ? "dash" : "hls");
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
