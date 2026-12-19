// Strict per-site carryover scope: one approved site plus its required auth subdomains, never a
// full profile dump. Exclusions fail closed; every cookie/origin/storage count and value is
// bounded before export, encryption and import.
import {
  type CarryoverSummary,
  CARRYOVER_MAX_COOKIES as MAX_COOKIES,
  CARRYOVER_MAX_ORIGINS as MAX_ORIGINS,
  CARRYOVER_MAX_STORAGE_ENTRIES as MAX_STORAGE,
  CARRYOVER_MAX_VALUE_CHARS as MAX_VALUE,
} from "@graft/protocol";
import { CarryoverError } from "./carryover-errors.js";
import { isSiteExcluded, normalizeExclusionSiteSafe } from "./site-carryover-policy-helpers.js";
import {
  cookieAppliesToOrigins,
  normalizeSessionOrigin,
  validateSessionBundle,
  type OriginSession,
  type SessionBundle,
  type SessionCookie,
} from "./session-bundle.js";

export interface CarryoverSiteScope {
  /** Normalized host[:port], for example x.com or 127.0.0.1:3000. */
  readonly site: string;
  readonly host: string;
  readonly scheme: "http:" | "https:";
  readonly origin: string;
  readonly account?: string;
}

export interface CarryoverScope extends CarryoverSiteScope {
  /** Allowed origins: the approved site plus auth subdomains, bounded. */
  readonly origins: string[];
  readonly excludedSites: string[];
}

export interface ScopeFilterResult {
  bundle: SessionBundle;
  skippedCookies: number;
  skippedOrigins: number;
}

export interface ScopeOptions {
  site: string;
  account?: string;
  /** Extra auth subdomain labels or hostnames (generic; never hardcoded personal domains). */
  authSubdomains?: readonly string[];
  /** Explicit auth origins that must share the site's registrable domain. */
  authOrigins?: readonly string[];
  excludedSites?: readonly string[];
}

const AUTH_SUBDOMAIN_LABELS = ["auth", "login", "accounts", "account", "signin", "id", "sso"];
const MULTI_PART_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.in",
  "net.in",
  "org.in",
  "com.br",
  "com.jp",
  "co.jp",
  "com.cn",
  "com.sg",
  "co.nz",
  "co.za",
]);

function parseHostPort(value: string): { site: string; host: string } {
  const trimmed = value.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || trimmed.length > 253 || /\s/.test(trimmed) || trimmed.includes("/"))
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site must be a bare hostname");
  let url: URL;
  try {
    url = new URL(`https://${trimmed}`);
  } catch {
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site is not a valid hostname");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site must be a bare hostname");
  if (url.hostname.length > 253)
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site hostname is too long");
  return { site: url.host.toLowerCase(), host: url.hostname.toLowerCase() };
}

/** Parses an approved site from a hostname or http(s) origin without a path/query/credentials. */
export function parseCarryoverSite(raw: string): CarryoverSiteScope {
  const value = String(raw ?? "").trim();
  if (!value) throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site is required");
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site URL is invalid");
    }
    if (url.username || url.password)
      throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site must not include credentials");
    if (url.pathname !== "/" && url.pathname !== "")
      throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "site must not include a path");
    if (url.search || url.hash)
      throw new CarryoverError(
        "CARRYOVER_SCOPE_MISMATCH",
        "site must not include a query/fragment",
      );
    const scheme = url.protocol === "http:" ? "http:" : "https:";
    return {
      site: url.host.toLowerCase(),
      host: url.hostname.toLowerCase(),
      scheme,
      origin: `${scheme}//${url.host.toLowerCase()}`,
    };
  }
  const { site, host } = parseHostPort(value);
  return { site, host, scheme: "https:", origin: `https://${site}` };
}

export { isSiteExcluded };

function registrableDomain(host: string): string {
  const labels = host.toLowerCase().split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(lastTwo) && labels.length >= 3) return labels.slice(-3).join(".");
  return lastTwo;
}

function sameSiteDomain(left: string, right: string): boolean {
  return registrableDomain(left) === registrableDomain(right);
}

function subdomainHost(labelOrHost: string, siteHost: string): string {
  const raw = labelOrHost.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
  if (!raw) throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "auth subdomain is empty");
  if (raw.includes(".")) return raw;
  if (!/^[a-z0-9-]+$/.test(raw))
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "auth subdomain label is invalid");
  return `${raw}.${siteHost}`;
}

function explicitAuthOrigins(
  site: CarryoverSiteScope,
  options: ScopeOptions,
  excluded: string[],
): string[] {
  const origins: string[] = [];
  for (const item of options.authSubdomains ?? []) {
    const host = subdomainHost(item, site.host);
    if (isSiteExcluded(host, excluded))
      throw new CarryoverError("SITE_EXCLUDED", `auth subdomain ${host} is excluded`);
    if (!sameSiteDomain(host, site.host))
      throw new CarryoverError(
        "CARRYOVER_SCOPE_MISMATCH",
        `auth subdomain ${host} is outside the approved site`,
      );
    origins.push(`${site.scheme}//${host}`);
  }
  for (const item of options.authOrigins ?? []) {
    const origin = normalizeSessionOrigin(item);
    const host = new URL(origin).hostname.toLowerCase();
    if (isSiteExcluded(host, excluded))
      throw new CarryoverError("SITE_EXCLUDED", `auth origin ${origin} is excluded`);
    if (!sameSiteDomain(host, site.host))
      throw new CarryoverError(
        "CARRYOVER_SCOPE_MISMATCH",
        `auth origin ${origin} is outside the approved site`,
      );
    origins.push(origin);
  }
  return origins;
}

/** Builds the exact bounded scope for one approved site; excluded sites fail closed. */
export function buildCarryoverScope(options: ScopeOptions): CarryoverScope {
  const site = parseCarryoverSite(options.site);
  const excluded = (options.excludedSites ?? [])
    .map((item) => normalizeExclusionSiteSafe(item))
    .filter((item): item is string => Boolean(item));
  if (isSiteExcluded(site.host, excluded))
    throw new CarryoverError("SITE_EXCLUDED", `${site.site} is on the carryover exclusion list`);
  const origins = new Set<string>([site.origin]);
  const ipLike = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(site.host) || site.host.includes(":");
  if (!ipLike && site.host.includes(".")) {
    for (const label of AUTH_SUBDOMAIN_LABELS) {
      const host = `${label}.${site.host}`;
      if (isSiteExcluded(host, excluded)) continue;
      origins.add(`${site.scheme}//${host}`);
    }
  }
  for (const origin of explicitAuthOrigins(site, options, excluded)) origins.add(origin);
  const list = [...origins].slice(0, MAX_ORIGINS);
  return {
    ...site,
    origins: list,
    excludedSites: excluded,
    ...(options.account ? { account: options.account } : {}),
  };
}

function normalizeCookieDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
}

/** True when a cookie domain stays inside the approved site/subdomain scope. */
export function cookieDomainInScope(domain: string, scope: CarryoverScope): boolean {
  const normalized = normalizeCookieDomain(domain);
  if (!normalized || isSiteExcluded(normalized, scope.excludedSites)) return false;
  if (!normalized.includes(".") && normalized !== scope.host) return false;
  return (
    normalized === scope.host ||
    scope.host.endsWith(`.${normalized}`) ||
    normalized.endsWith(`.${scope.host}`)
  );
}

export function cookieInScope(cookie: SessionCookie, scope: CarryoverScope): boolean {
  if (!cookieDomainInScope(cookie.domain, scope)) return false;
  return cookieAppliesToOrigins(cookie, scope.origins);
}

function originInScope(origin: string, scope: CarryoverScope): boolean {
  try {
    return scope.origins.includes(normalizeSessionOrigin(origin));
  } catch {
    return false;
  }
}

function checkValueBounds(value: string, label: string): void {
  if (value.length > MAX_VALUE)
    throw new CarryoverError(
      "CARRYOVER_BOUNDS",
      `${label} exceeds the ${MAX_VALUE}-character carryover limit`,
    );
}

function boundOrigins(origins: OriginSession[]): OriginSession[] {
  let entries = 0;
  const bounded: OriginSession[] = [];
  for (const origin of origins) {
    const localStorage: Record<string, string> = {};
    const sessionStorage: Record<string, string> = {};
    for (const [key, value] of Object.entries(origin.localStorage)) {
      checkValueBounds(key, "storage key");
      checkValueBounds(value, "storage value");
      localStorage[key] = value;
      entries += 1;
    }
    for (const [key, value] of Object.entries(origin.sessionStorage)) {
      checkValueBounds(key, "storage key");
      checkValueBounds(value, "storage value");
      sessionStorage[key] = value;
      entries += 1;
    }
    bounded.push({ origin: origin.origin, localStorage, sessionStorage });
  }
  if (entries > MAX_STORAGE)
    throw new CarryoverError(
      "CARRYOVER_BOUNDS",
      `${entries} storage entries exceed the ${MAX_STORAGE}-entry carryover limit`,
    );
  return bounded;
}

/** Filters an exported bundle to the exact scope and enforces all size/count bounds. */
export function filterCarryoverBundle(input: unknown, scope: CarryoverScope): ScopeFilterResult {
  const bundle = validateSessionBundle(input);
  const origins = bundle.origins.filter(
    (origin) =>
      originInScope(origin.origin, scope) &&
      (Object.keys(origin.localStorage).length > 0 ||
        Object.keys(origin.sessionStorage).length > 0),
  );
  const cookies = bundle.cookies.filter((cookie) => {
    if (!cookieInScope(cookie, scope)) return false;
    checkValueBounds(cookie.name, "cookie name");
    checkValueBounds(cookie.value, "cookie value");
    checkValueBounds(cookie.domain, "cookie domain");
    checkValueBounds(cookie.path, "cookie path");
    return true;
  });
  if (origins.length > MAX_ORIGINS)
    throw new CarryoverError("CARRYOVER_BOUNDS", `scope has more than ${MAX_ORIGINS} origins`);
  if (cookies.length > MAX_COOKIES)
    throw new CarryoverError(
      "CARRYOVER_BOUNDS",
      `${cookies.length} cookies exceed the ${MAX_COOKIES}-cookie carryover limit`,
    );
  const filtered: SessionBundle = {
    version: bundle.version,
    createdAt: bundle.createdAt,
    origins: boundOrigins(origins),
    cookies,
    ...(bundle.userAgent ? { userAgent: bundle.userAgent } : {}),
    ...(bundle.notes ? { notes: bundle.notes } : {}),
  };
  return {
    bundle: filtered,
    skippedCookies: bundle.cookies.length - cookies.length,
    skippedOrigins: bundle.origins.length - origins.length,
  };
}

/** True when a tab URL's host belongs to the approved site (including www/subdomains). */
export function siteMatchesHost(siteHost: string, host: string): boolean {
  const site = siteHost
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  const target = host.toLowerCase().replace(/\.$/, "");
  return target === site || target === `www.${site}` || target.endsWith(`.${site}`);
}

export function siteMatchesUrl(siteHost: string, rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return siteMatchesHost(siteHost, url.hostname);
  } catch {
    return false;
  }
}

export function emptyCarryoverBundle(): SessionBundle {
  return { version: 1, createdAt: 0, origins: [], cookies: [] };
}

/** Non-secret carryover summary for a filtered bundle. */
export function carryoverSummaryOfBundle(bundle: {
  origins: Array<{ localStorage: Record<string, string>; sessionStorage: Record<string, string> }>;
  cookies: unknown[];
}): CarryoverSummary {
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
    importedCookies: 0,
  };
}
