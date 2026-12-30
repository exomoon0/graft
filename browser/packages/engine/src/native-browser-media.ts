// page.media(): what this tab (and its iframes/workers) requested as a manifest, parsed into
// masters, variants and playlists. The page only has to ask; the host already recorded the URLs
// and their headers, fetches the text and runs the pure parsers in media-manifest.ts.
import { parseManifest, type ParsedManifest } from "./media-manifest.js";
import { recorderOf } from "./native-browser-network.js";
import {
  detectProtectedMedia,
  isSignedUrlExpired,
  redactMediaHeaders,
  redactMediaUrl,
  type MediaUnavailableReason,
} from "./unified-media.js";

const MAX_MANIFEST_BYTES = 2_000_000;
const MAX_MANIFESTS = 5;

export interface MediaRequest {
  url?: string;
  headers?: Record<string, string>;
}

export interface MediaAnswer extends ParsedManifest {
  headers: Record<string, string>;
  manifests: string[];
  protected?: boolean;
  unavailableReason?: MediaUnavailableReason;
  unavailableReasons?: Array<{ url: string; reason: MediaUnavailableReason }>;
}

function isManifest(url: string): boolean {
  return /\.(m3u8|mpd)([?#]|$)/i.test(url) || /\/manifest[^/]*\.(m3u8|mpd)/i.test(url);
}

interface FetchManifestResult {
  text?: string;
  reason?: MediaUnavailableReason;
}

async function fetchText(
  url: string,
  headers: Record<string, string>,
): Promise<FetchManifestResult> {
  if (isSignedUrlExpired(url)) return { reason: "signed_url_expired" };
  try {
    const response = await fetch(url, {
      headers,
      credentials: "include",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return {
        reason:
          response.status === 403 || response.status === 410
            ? "signed_url_expired"
            : "fetch_failed",
      };
    }
    const text = await response.text();
    return { text: text.length > MAX_MANIFEST_BYTES ? text.slice(0, MAX_MANIFEST_BYTES) : text };
  } catch {
    return { reason: "fetch_failed" };
  }
}

/**
 * Manifests the tab requested (or one named URL), parsed. A master playlist is merged with the
 * variant playlist it points at only as URLs and metadata; variants keep their own URL.
 * Headers and manifest URLs are redacted before leaving the engine.
 */
export async function mediaCall(tabId: number, request: MediaRequest = {}): Promise<MediaAnswer> {
  const candidates = request.url
    ? [{ url: request.url, headers: request.headers ?? {} }]
    : [...(recorderOf(tabId)?.entries.values() ?? [])]
        .filter((entry) => isManifest(entry.url))
        .slice(-MAX_MANIFESTS)
        .map((entry) => ({ url: entry.url, headers: entry.requestHeaders ?? {} }));
  const seen = new Set<string>();
  const answer: MediaAnswer = { masters: [], playlists: [], headers: {}, manifests: [] };
  const unavailableReasons: Array<{ url: string; reason: MediaUnavailableReason }> = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    const safeUrl = redactMediaUrl(candidate.url);
    const fetched = await fetchText(candidate.url, candidate.headers);
    if (!fetched.text) {
      if (fetched.reason) unavailableReasons.push({ url: safeUrl, reason: fetched.reason });
      continue;
    }
    const protection = detectProtectedMedia({ manifestText: fetched.text });
    if (protection.protected) {
      answer.protected = true;
      unavailableReasons.push({
        url: safeUrl,
        reason: protection.reason ?? "drm_protected",
      });
      continue;
    }
    const parsed = parseManifest(candidate.url, fetched.text);
    if (!parsed.masters.length && !parsed.playlists.length) continue;
    answer.masters.push(
      ...parsed.masters.map((m) => ({
        url: redactMediaUrl(m.url),
        variants: m.variants.map((v) => ({
          ...v,
          ...(v.url ? { url: redactMediaUrl(v.url) } : {}),
        })),
      })),
    );
    answer.playlists.push(
      ...parsed.playlists.map((p) => ({
        ...p,
        url: redactMediaUrl(p.url),
      })),
    );
    answer.manifests.push(safeUrl);
    if (!Object.keys(answer.headers).length) {
      Object.assign(answer.headers, redactMediaHeaders(candidate.headers));
    }
  }
  if (unavailableReasons.length) {
    answer.unavailableReasons = unavailableReasons;
    if (!answer.manifests.length) {
      answer.unavailableReason = unavailableReasons[0]!.reason;
    }
  }
  return answer;
}
