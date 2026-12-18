// Scoped CDP export/import for site carryover: cookies and DOMStorage only for the approved
// site origins, never a full profile dump. Values travel only in memory and the encrypted
// envelope; summaries and receipts carry counts only.
import type { CarryoverSummary } from "@graft/protocol";
import { CarryoverError } from "./carryover-errors.js";
import { exportSessionViaCdp, type CdpSend, type ExportSessionResult } from "./session-sync-cdp.js";
import { validateSessionBundle, type SessionBundle, type SessionCookie } from "./session-bundle.js";
import {
  cookieInScope,
  filterCarryoverBundle,
  type CarryoverScope,
} from "./site-carryover-scope.js";

export interface ScopedExportResult extends ExportSessionResult {
  summary: CarryoverSummary;
  skippedCookies: number;
  skippedOrigins: number;
}

export interface ScopedImportOptions {
  scope: CarryoverScope;
  /** URL to navigate after writing cookies/storage; defaults to the approved site origin. */
  url?: string;
  /** Reload instead of navigating when true. */
  reload?: boolean;
  cookieChunkSize?: number;
}

export interface ScopedImportResult {
  summary: CarryoverSummary;
  reloaded: "navigate" | "reload";
}

const MAX_COOKIE_CHUNK = 500;

/** Exports only the approved site's cookies and DOMStorage over CDP and filters them strictly. */
export async function exportScopedCarryoverViaCdp(
  cdpSend: CdpSend,
  scope: CarryoverScope,
  now: () => number = Date.now,
): Promise<ScopedExportResult> {
  const result = await exportSessionViaCdp(cdpSend, {
    origins: scope.origins,
    captureUserAgent: false,
    now,
  });
  const filtered = filterCarryoverBundle(result.bundle, scope);
  return {
    ...result,
    bundle: filtered.bundle,
    skippedCookies: filtered.skippedCookies,
    skippedOrigins: filtered.skippedOrigins,
    summary: summaryOf(filtered.bundle, filtered.skippedCookies),
  };
}

function summaryOf(bundle: SessionBundle, skippedCookies: number): CarryoverSummary {
  let localStorageEntries = 0;
  let sessionStorageEntries = 0;
  for (const origin of bundle.origins) {
    localStorageEntries += Object.keys(origin.localStorage).length;
    sessionStorageEntries += Object.keys(origin.sessionStorage).length;
  }
  return {
    origins: bundle.origins.length,
    cookies: bundle.cookies.length,
    localStorageEntries,
    sessionStorageEntries,
    skippedCookies,
  };
}

interface CdpCookie extends Record<string, unknown> {
  name?: unknown;
  domain?: unknown;
  path?: unknown;
  value?: unknown;
}

function scopedExistingCookies(response: unknown, scope: CarryoverScope): SessionCookie[] {
  const raw = (response as { cookies?: unknown })?.cookies;
  if (!Array.isArray(raw)) return [];
  const cookies: SessionCookie[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const cookie = item as CdpCookie;
    if (
      typeof cookie.name !== "string" ||
      typeof cookie.value !== "string" ||
      typeof cookie.domain !== "string"
    )
      continue;
    const mapped: SessionCookie = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: typeof cookie.path === "string" ? cookie.path : "/",
    };
    if (cookieInScope(mapped, scope)) cookies.push(mapped);
  }
  return cookies;
}

async function clearScopedCookies(cdpSend: CdpSend, scope: CarryoverScope): Promise<void> {
  let response: unknown;
  try {
    response = await cdpSend("Network.getCookies", { urls: scope.origins });
  } catch {
    return;
  }
  for (const cookie of scopedExistingCookies(response, scope)) {
    try {
      await cdpSend("Network.deleteCookies", {
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
      });
    } catch {
      // A stale cookie that cannot be deleted is overwritten by setCookies when names match.
    }
  }
}

async function writeCookies(
  cdpSend: CdpSend,
  cookies: SessionCookie[],
  chunkOption: number | undefined,
): Promise<void> {
  if (!cookies.length) return;
  const chunkSize = Math.max(1, Math.min(MAX_COOKIE_CHUNK, Math.floor(chunkOption ?? 50)));
  for (let index = 0; index < cookies.length; index += chunkSize) {
    const chunk = cookies.slice(index, index + chunkSize).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires ?? -1,
      secure: cookie.secure ?? false,
      httpOnly: cookie.httpOnly ?? false,
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    }));
    try {
      await cdpSend("Network.setCookies", { cookies: chunk });
    } catch (error) {
      throw new CarryoverError(
        "CARRYOVER_IMPORT_FAILED",
        `Network.setCookies failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function writeStorage(cdpSend: CdpSend, bundle: SessionBundle): Promise<void> {
  try {
    await cdpSend("DOMStorage.enable", {});
  } catch {
    // DOMStorage may be unavailable; cookie-only carryover still proceeds.
  }
  for (const origin of bundle.origins) {
    for (const isLocalStorage of [true, false]) {
      const items = isLocalStorage ? origin.localStorage : origin.sessionStorage;
      const keys = Object.keys(items);
      if (!keys.length) continue;
      const storageId = { securityOrigin: origin.origin, isLocalStorage };
      try {
        await cdpSend("DOMStorage.clear", { storageId });
      } catch {
        // An origin with no storage yet cannot be cleared; writing still works.
      }
      for (const key of keys) {
        try {
          await cdpSend("DOMStorage.setDOMStorageItem", {
            storageId,
            key,
            value: items[key] ?? "",
          });
        } catch (error) {
          throw new CarryoverError(
            "CARRYOVER_IMPORT_FAILED",
            `DOMStorage.setDOMStorageItem failed for ${origin.origin}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }
}

async function navigateOrReload(
  cdpSend: CdpSend,
  options: ScopedImportOptions,
): Promise<"navigate" | "reload"> {
  try {
    await cdpSend("Page.enable", {});
  } catch {
    // Page.enable is optional for navigate/reload and event delivery only.
  }
  try {
    if (options.reload) {
      await cdpSend("Page.reload", { ignoreCache: true });
      return "reload";
    }
    await cdpSend("Page.navigate", { url: options.url ?? options.scope.origin });
    return "navigate";
  } catch (error) {
    throw new CarryoverError(
      "CARRYOVER_IMPORT_FAILED",
      `destination reload failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Writes the scoped bundle into the destination tab over CDP, then navigates/reloads. */
export async function importScopedCarryoverViaCdp(
  cdpSend: CdpSend,
  bundleInput: unknown,
  options: ScopedImportOptions,
): Promise<ScopedImportResult> {
  if (typeof cdpSend !== "function")
    throw new CarryoverError("CARRYOVER_IMPORT_FAILED", "import needs a CDP send function");
  const validated = validateSessionBundle(bundleInput);
  const filtered = filterCarryoverBundle(validated, options.scope);
  const bundle = filtered.bundle;
  if (!bundle.cookies.length && !bundle.origins.some(hasStorage))
    throw new CarryoverError("CARRYOVER_SOURCE_EMPTY", "no scoped cookies or storage to import");
  await clearScopedCookies(cdpSend, options.scope);
  await writeCookies(cdpSend, bundle.cookies, options.cookieChunkSize);
  await writeStorage(cdpSend, bundle);
  const reloaded = await navigateOrReload(cdpSend, options);
  return {
    summary: {
      ...summaryOf(bundle, filtered.skippedCookies),
      importedCookies: bundle.cookies.length,
    },
    reloaded,
  };
}

function hasStorage(origin: SessionBundle["origins"][number]): boolean {
  return (
    Object.keys(origin.localStorage).length > 0 || Object.keys(origin.sessionStorage).length > 0
  );
}
