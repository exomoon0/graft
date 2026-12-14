// CDP export/import for session bundles: collect cookies and per-origin storage from a live
// tab, or write a bundle into one. Dry runs report counts and make no write calls; summaries
// never carry cookie or storage values.

import {
  SESSION_BUNDLE_VERSION,
  SessionSyncError,
  cookieAppliesToOrigins,
  normalizeSessionOrigin,
  validateSessionBundle,
  type OriginSession,
  type SessionBundle,
  type SessionCookie,
} from "./session-bundle.js";

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface ExportSessionOptions {
  origins: string[];
  notes?: string;
  /** Ask the attached tab for `navigator.userAgent` via `Runtime.evaluate`. */
  captureUserAgent?: boolean;
  /** Caller-supplied user agent, used when capture is skipped. */
  userAgent?: string;
  now?: () => number;
  onWarning?: (message: string) => void;
}

export interface ExportSessionResult {
  bundle: SessionBundle;
  warnings: string[];
}

export interface ImportSessionOptions {
  dryRun?: boolean;
  includeCookies?: boolean;
  includeStorage?: boolean;
  /** Restricted to these origins. Defaults to every origin in the bundle. */
  origins?: string[];
  /** Clear each origin's storage before writing. Defaults to true. */
  replaceStorage?: boolean;
  /** Cookies per `Network.setCookies` call. Defaults to 50. */
  cookieChunkSize?: number;
}

export interface ImportSessionSummary {
  dryRun: boolean;
  origins: number;
  cookies: number;
  localStorageEntries: number;
  sessionStorageEntries: number;
  skippedCookies: number;
  /** Origins and storage counts only; never cookie or storage values. */
  detail: Array<{ origin: string; localStorage: number; sessionStorage: number }>;
}

interface CdpCookie extends Record<string, unknown> {
  name?: unknown;
  value?: unknown;
  domain?: unknown;
  path?: unknown;
  expires?: unknown;
  secure?: unknown;
  httpOnly?: unknown;
  sameSite?: unknown;
}

function cdpSameSite(value: unknown): SessionCookie["sameSite"] | undefined {
  if (value === "Strict" || value === "Lax" || value === "None") return value;
  return undefined;
}

function cookieStringFields(
  cookie: CdpCookie,
): { name: string; value: string; domain: string } | null {
  if (typeof cookie.name !== "string") return null;
  if (typeof cookie.value !== "string") return null;
  if (typeof cookie.domain !== "string") return null;
  return { name: cookie.name, value: cookie.value, domain: cookie.domain };
}

function mapCdpCookie(cookie: CdpCookie): SessionCookie | null {
  const fields = cookieStringFields(cookie);
  if (fields === null) return null;
  const sameSite = cdpSameSite(cookie.sameSite);
  return {
    ...fields,
    path: typeof cookie.path === "string" ? cookie.path : "/",
    ...(typeof cookie.expires === "number" && cookie.expires >= 0
      ? { expires: cookie.expires }
      : {}),
    ...(typeof cookie.secure === "boolean" ? { secure: cookie.secure } : {}),
    ...(typeof cookie.httpOnly === "boolean" ? { httpOnly: cookie.httpOnly } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
}

function storageId(origin: string, isLocalStorage: boolean): Record<string, unknown> {
  return { securityOrigin: origin, isLocalStorage };
}

async function readStorage(
  cdpSend: CdpSend,
  origin: string,
  isLocalStorage: boolean,
  warnings: string[],
): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  try {
    const result = (await cdpSend("DOMStorage.getDOMStorageItems", {
      storageId: storageId(origin, isLocalStorage),
    })) as { entries?: unknown };
    const rows = Array.isArray(result?.entries) ? result.entries : [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const [key, value] = row;
      if (typeof key !== "string" || typeof value !== "string") continue;
      entries[key] = value;
    }
  } catch (error) {
    // An origin without storage is normal; an empty record is the right answer.
    warnings.push(
      `${isLocalStorage ? "localStorage" : "sessionStorage"} unavailable for ${origin}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return entries;
}

async function captureUserAgent(
  cdpSend: CdpSend,
  fallback: string | undefined,
  capture: boolean | undefined,
  warnings: string[],
): Promise<string | undefined> {
  if (!capture) return fallback;
  try {
    const evaluated = (await cdpSend("Runtime.evaluate", {
      expression: "navigator.userAgent",
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    return typeof evaluated?.result?.value === "string" ? evaluated.result.value : fallback;
  } catch (error) {
    warnings.push(
      `user agent capture failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return fallback;
  }
}

async function fetchCdpCookies(cdpSend: CdpSend, origins: string[]): Promise<SessionCookie[]> {
  let response: { cookies?: unknown };
  try {
    response = (await cdpSend("Network.getCookies", { urls: origins })) as {
      cookies?: unknown;
    };
  } catch (error) {
    throw new SessionSyncError(
      "CDP_FAILED",
      `Network.getCookies failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const raw = Array.isArray(response?.cookies) ? response.cookies : [];
  return raw
    .map((cookie) => mapCdpCookie(cookie as CdpCookie))
    .filter((cookie): cookie is SessionCookie => cookie !== null);
}

async function enableDomStorage(cdpSend: CdpSend, warnings: string[]): Promise<void> {
  try {
    await cdpSend("DOMStorage.enable", {});
  } catch (error) {
    warnings.push(
      `DOMStorage.enable failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Export cookies and per-origin web storage from a live tab over CDP.
 * Values travel straight into the bundle; nothing is written to disk here.
 */
export async function exportSessionViaCdp(
  cdpSend: CdpSend,
  options: ExportSessionOptions,
): Promise<ExportSessionResult> {
  if (typeof cdpSend !== "function") {
    throw new SessionSyncError("CDP_FAILED", "exportSessionViaCdp needs a CDP send function");
  }
  const origins = [...new Set(options.origins.map(normalizeSessionOrigin))];
  if (origins.length === 0) {
    throw new SessionSyncError("INVALID_BUNDLE", "exportSessionViaCdp needs at least one origin");
  }
  const warnings: string[] = [];
  const userAgent = await captureUserAgent(
    cdpSend,
    options.userAgent,
    options.captureUserAgent,
    warnings,
  );
  const cookies = await fetchCdpCookies(cdpSend, origins);
  await enableDomStorage(cdpSend, warnings);
  const originSessions: OriginSession[] = [];
  for (const origin of origins) {
    const localStorage = await readStorage(cdpSend, origin, true, warnings);
    const sessionStorage = await readStorage(cdpSend, origin, false, warnings);
    originSessions.push({ origin, localStorage, sessionStorage });
  }
  const bundle: SessionBundle = {
    version: SESSION_BUNDLE_VERSION,
    createdAt: options.now ? options.now() : Date.now(),
    origins: originSessions,
    cookies,
    ...(userAgent ? { userAgent } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  };
  if (options.onWarning) {
    for (const warning of warnings) options.onWarning(warning);
  }
  return { bundle, warnings };
}

const MAX_COOKIE_CHUNK = 500;

interface ImportPlan {
  targetOrigins: string[];
  selectedOrigins: OriginSession[];
  cookiesToWrite: SessionCookie[];
  skippedCookies: number;
  summary: ImportSessionSummary;
}

function planImport(bundle: SessionBundle, options: ImportSessionOptions): ImportPlan {
  const targetOrigins = options.origins
    ? [...new Set(options.origins.map(normalizeSessionOrigin))]
    : bundle.origins.map((origin) => origin.origin);
  const targetSet = new Set(targetOrigins);
  const selectedOrigins = bundle.origins.filter((origin) => targetSet.has(origin.origin));
  const includeCookies = options.includeCookies ?? true;
  const includeStorage = options.includeStorage ?? true;
  let skippedCookies = 0;
  const cookiesToWrite: SessionCookie[] = [];
  if (includeCookies) {
    for (const cookie of bundle.cookies) {
      if (options.origins && !cookieAppliesToOrigins(cookie, targetOrigins)) {
        skippedCookies += 1;
        continue;
      }
      cookiesToWrite.push(cookie);
    }
  }
  const localTotal = selectedOrigins.reduce(
    (sum, origin) => sum + Object.keys(origin.localStorage).length,
    0,
  );
  const sessionTotal = selectedOrigins.reduce(
    (sum, origin) => sum + Object.keys(origin.sessionStorage).length,
    0,
  );
  const summary: ImportSessionSummary = {
    dryRun: options.dryRun ?? false,
    origins: selectedOrigins.length,
    cookies: includeCookies ? cookiesToWrite.length : 0,
    localStorageEntries: includeStorage ? localTotal : 0,
    sessionStorageEntries: includeStorage ? sessionTotal : 0,
    skippedCookies,
    detail: selectedOrigins.map((origin) => ({
      origin: origin.origin,
      localStorage: includeStorage ? Object.keys(origin.localStorage).length : 0,
      sessionStorage: includeStorage ? Object.keys(origin.sessionStorage).length : 0,
    })),
  };
  return { targetOrigins, selectedOrigins, cookiesToWrite, skippedCookies, summary };
}

async function writeCdpCookies(
  cdpSend: CdpSend,
  cookies: SessionCookie[],
  chunkOption: number | undefined,
): Promise<void> {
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
      throw new SessionSyncError(
        "CDP_FAILED",
        `Network.setCookies failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function writeCdpStorage(
  cdpSend: CdpSend,
  selectedOrigins: OriginSession[],
  replace: boolean,
): Promise<void> {
  for (const origin of selectedOrigins) {
    for (const isLocalStorage of [true, false]) {
      await writeOneStorage(cdpSend, origin, isLocalStorage, replace);
    }
  }
}

async function writeOneStorage(
  cdpSend: CdpSend,
  origin: OriginSession,
  isLocalStorage: boolean,
  replace: boolean,
): Promise<void> {
  const items = isLocalStorage ? origin.localStorage : origin.sessionStorage;
  const keys = Object.keys(items);
  if (keys.length === 0) return;
  const id = storageId(origin.origin, isLocalStorage);
  if (replace) {
    try {
      await cdpSend("DOMStorage.clear", { storageId: id });
    } catch {
      // An origin with no storage yet cannot be cleared; writing still works.
    }
  }
  for (const key of keys) {
    try {
      await cdpSend("DOMStorage.setDOMStorageItem", {
        storageId: id,
        key,
        value: items[key] ?? "",
      });
    } catch (error) {
      throw new SessionSyncError(
        "CDP_FAILED",
        `DOMStorage.setDOMStorageItem failed for ${origin.origin}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/**
 * Write a bundle into a running Chrome profile over CDP. `dryRun` reports the
 * counts it would write and performs no CDP write calls at all.
 */
export async function importSessionViaCdp(
  cdpSend: CdpSend,
  bundleInput: SessionBundle,
  options: ImportSessionOptions = {},
): Promise<ImportSessionSummary> {
  if (typeof cdpSend !== "function") {
    throw new SessionSyncError("CDP_FAILED", "importSessionViaCdp needs a CDP send function");
  }
  const bundle = validateSessionBundle(bundleInput);
  const plan = planImport(bundle, options);
  if (options.dryRun) return plan.summary;
  const includeCookies = options.includeCookies ?? true;
  const includeStorage = options.includeStorage ?? true;
  if (includeCookies && plan.cookiesToWrite.length > 0) {
    await writeCdpCookies(cdpSend, plan.cookiesToWrite, options.cookieChunkSize);
  }
  if (includeStorage) {
    const warnings: string[] = [];
    await enableDomStorage(cdpSend, warnings);
    await writeCdpStorage(cdpSend, plan.selectedOrigins, options.replaceStorage ?? true);
  }
  return plan.summary;
}
