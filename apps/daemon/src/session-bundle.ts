// Session bundle types and validation: a plain, serialisable record of cookies and per-origin
// web storage. Nothing here touches disk, the network, or a browser.

export const SESSION_BUNDLE_VERSION = 1;
export const SESSION_CIPHER = "aes-256-gcm";
export const SESSION_KDF = "scrypt";

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds. Omit or set -1 for a session cookie. */
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface OriginSession {
  /** Scheme + host + optional port, no trailing slash. */
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface SessionBlobMeta {
  originCount: number;
  cookieCount: number;
  localStorageEntries: number;
  sessionStorageEntries: number;
}

export interface SessionBundle {
  version: typeof SESSION_BUNDLE_VERSION;
  createdAt: number;
  origins: OriginSession[];
  cookies: SessionCookie[];
  userAgent?: string;
  notes?: string;
}

export type SessionSyncErrorCode =
  | "INVALID_BUNDLE"
  | "INVALID_BLOB"
  | "UNSUPPORTED_VERSION"
  | "INSECURE_ORIGIN"
  | "DECRYPT_FAILED"
  | "CDP_FAILED"
  | "DESTINATION_NOT_EMPTY"
  | "PREFLIGHT_FAILED";

export class SessionSyncError extends Error {
  readonly code: SessionSyncErrorCode;

  constructor(code: SessionSyncErrorCode, message: string) {
    super(message);
    this.name = "SessionSyncError";
    this.code = code;
  }
}

/** Normalise an origin, rejecting anything that is not plain http(s). */
export function normalizeSessionOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new SessionSyncError("INSECURE_ORIGIN", `Not a valid origin: ${origin}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SessionSyncError(
      "INSECURE_ORIGIN",
      `Only http(s) origins can be copied, received ${url.protocol}`,
    );
  }
  return url.origin;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringRecord(value: unknown, origin: string): Record<string, string> {
  if (!isPlainObject(value)) {
    throw new SessionSyncError("INVALID_BUNDLE", `${origin} storage must be an object`);
  }
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      throw new SessionSyncError(
        "INVALID_BUNDLE",
        `${origin} storage value for "${key}" must be a string`,
      );
    }
    record[key] = item;
  }
  return record;
}

const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"]);

function validateBundleOrigins(input: Record<string, unknown>): OriginSession[] {
  if (!Array.isArray(input.origins)) {
    throw new SessionSyncError("INVALID_BUNDLE", "Session bundle needs an origins array");
  }
  const seen = new Set<string>();
  const origins: OriginSession[] = [];
  for (const entry of input.origins) {
    if (!isPlainObject(entry) || typeof entry.origin !== "string") {
      throw new SessionSyncError("INVALID_BUNDLE", "Every origin entry needs an origin string");
    }
    const origin = normalizeSessionOrigin(entry.origin);
    if (seen.has(origin)) {
      throw new SessionSyncError("INVALID_BUNDLE", `Duplicate origin in bundle: ${origin}`);
    }
    seen.add(origin);
    origins.push({
      origin,
      localStorage: validateStringRecord(entry.localStorage ?? {}, origin),
      sessionStorage: validateStringRecord(entry.sessionStorage ?? {}, origin),
    });
  }
  return origins;
}

function bundleCookie(entry: unknown): SessionCookie {
  if (!isPlainObject(entry)) {
    throw new SessionSyncError("INVALID_BUNDLE", "Every cookie must be an object");
  }
  for (const field of ["name", "value", "domain", "path"] as const) {
    if (typeof entry[field] !== "string") {
      throw new SessionSyncError("INVALID_BUNDLE", `Cookie is missing a string ${field}`);
    }
  }
  const sameSite =
    typeof entry.sameSite === "string" && SAME_SITE_VALUES.has(entry.sameSite)
      ? (entry.sameSite as SessionCookie["sameSite"])
      : undefined;
  return {
    name: entry.name as string,
    value: entry.value as string,
    domain: entry.domain as string,
    path: entry.path as string,
    ...(typeof entry.expires === "number" && Number.isFinite(entry.expires)
      ? { expires: entry.expires }
      : {}),
    ...(typeof entry.secure === "boolean" ? { secure: entry.secure } : {}),
    ...(typeof entry.httpOnly === "boolean" ? { httpOnly: entry.httpOnly } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
}

function validateBundleCookies(input: Record<string, unknown>): SessionCookie[] {
  if (!Array.isArray(input.cookies)) {
    throw new SessionSyncError("INVALID_BUNDLE", "Session bundle needs a cookies array");
  }
  return input.cookies.map(bundleCookie);
}

/** Validate and normalise an untrusted bundle. Throws a typed error on bad input. */
export function validateSessionBundle(input: unknown): SessionBundle {
  if (!isPlainObject(input)) {
    throw new SessionSyncError("INVALID_BUNDLE", "Session bundle must be an object");
  }
  if (input.version !== SESSION_BUNDLE_VERSION) {
    throw new SessionSyncError(
      "UNSUPPORTED_VERSION",
      `Unsupported session bundle version: ${String(input.version)}`,
    );
  }
  const createdAt =
    typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : 0;
  return {
    version: SESSION_BUNDLE_VERSION,
    createdAt,
    origins: validateBundleOrigins(input),
    cookies: validateBundleCookies(input),
    ...(typeof input.userAgent === "string" ? { userAgent: input.userAgent } : {}),
    ...(typeof input.notes === "string" ? { notes: input.notes } : {}),
  };
}

export function metaForBundle(bundle: SessionBundle): SessionBlobMeta {
  let localStorageEntries = 0;
  let sessionStorageEntries = 0;
  for (const origin of bundle.origins) {
    localStorageEntries += Object.keys(origin.localStorage).length;
    sessionStorageEntries += Object.keys(origin.sessionStorage).length;
  }
  return {
    originCount: bundle.origins.length,
    cookieCount: bundle.cookies.length,
    localStorageEntries,
    sessionStorageEntries,
  };
}

/** Non-secret summary of a bundle, safe to print. */
export function summarizeSessionBundle(input: SessionBundle): SessionBlobMeta & {
  origins: Array<{ origin: string; localStorage: number; sessionStorage: number }>;
  hasUserAgent: boolean;
  createdAt: number;
} {
  const bundle = validateSessionBundle(input);
  const meta = metaForBundle(bundle);
  return {
    ...meta,
    createdAt: bundle.createdAt,
    hasUserAgent: typeof bundle.userAgent === "string" && bundle.userAgent.length > 0,
    origins: bundle.origins.map((origin) => ({
      origin: origin.origin,
      localStorage: Object.keys(origin.localStorage).length,
      sessionStorage: Object.keys(origin.sessionStorage).length,
    })),
  };
}

function domainMatches(domain: string, host: string): boolean {
  const normalized = domain.startsWith(".") ? domain.slice(1).toLowerCase() : domain.toLowerCase();
  const target = host.toLowerCase();
  return target === normalized || target.endsWith(`.${normalized}`);
}

/** True when a cookie's domain applies to at least one of the given origins. */
export function cookieAppliesToOrigins(cookie: SessionCookie, origins: readonly string[]): boolean {
  for (const origin of origins) {
    let host: string;
    try {
      host = new URL(origin).hostname;
    } catch {
      continue;
    }
    if (domainMatches(cookie.domain, host)) return true;
  }
  return false;
}
