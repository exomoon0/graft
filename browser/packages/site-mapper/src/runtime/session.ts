import { createHash } from "node:crypto";

// A session exported from the user's browser (only when they ask for it): cookies for the
// site's origins plus web storage, so calls can run from Node without a browser.

/**
 * The bridge page-session name for one browser identity: pooled tabs and variables live per
 * bridge session, so two Chrome profiles never share a page session (or its tabs).
 */
export function pageSessionFor(browserIdentity?: string): string {
  if (!browserIdentity) return "site-to-api";
  const hash = createHash("sha256").update(browserIdentity).digest("hex").slice(0, 12);
  return `site-to-api-${hash}`;
}

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure?: boolean;
  httpOnly?: boolean;
  /** When true, the cookie belongs to one host only (RFC 6265). CDP cookies omit this field. */
  hostOnly?: boolean;
  /** Seconds since the epoch; -1 or missing for session cookies. */
  expires?: number;
}

export interface SessionFile {
  site: string;
  savedAt: string;
  /**
   * The stable identity (client instance id) of the browser profile this session was exported
   * from. Scoped sessions refuse to load under any other identity, so one Chrome profile's
   * sign-in can never be replayed as another profile's.
   */
  browserIdentity?: string;
  userAgent?: string;
  language?: string;
  cookies: SessionCookie[];
  /** By origin. */
  localStorage?: Record<string, Record<string, string>>;
  sessionStorage?: Record<string, Record<string, string>>;
}

/**
 * RFC 6265 §5.1.3 domain matching. A host-only cookie matches just its exact host. A domain
 * cookie (`hostOnly: false`, stored bare) also covers subdomains. CDP cookies have no
 * `hostOnly` field, so the leading dot is the only signal there — a bare domain must never be
 * sent to a lookalike or a subdomain.
 */
function domainMatches(host: string, domain: string, hostOnly?: boolean): boolean {
  const bare = domain.replace(/^\./, "").toLowerCase();
  const name = host.toLowerCase();
  if (hostOnly === true) return name === bare;
  if (hostOnly === false) return name === bare || name.endsWith("." + bare);
  if (!domain.startsWith(".")) return name === bare;
  return name === bare || name.endsWith("." + bare);
}

/** RFC 6265 §5.1.4 path matching: equal, or a prefix that ends in `/`, or a prefix whose next
 * request-path character is `/`. A plain prefix match would send `/foobar` cookies to `/foo`. */
export function cookiePathMatches(requestPath: string, cookiePath: string): boolean {
  const path = requestPath || "/";
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || path[cookiePath.length] === "/";
}

/** RFC 6265 §5.1.4 default path: the request URI's directory, down to the last `/`. */
export function cookieDefaultPath(requestPath: string): string {
  if (!requestPath.startsWith("/")) return "/";
  const lastSlash = requestPath.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : requestPath.slice(0, lastSlash);
}

export function cookieHeader(session: SessionFile, url: string, nowSeconds?: number): string {
  const target = new URL(url);
  const now = nowSeconds ?? Date.now() / 1000;
  return session.cookies
    .filter(
      (cookie) =>
        domainMatches(target.hostname, cookie.domain, cookie.hostOnly) &&
        cookiePathMatches(target.pathname || "/", cookie.path || "/") &&
        (!cookie.secure ||
          target.protocol === "https:" ||
          target.hostname === "localhost" ||
          target.hostname === "127.0.0.1") &&
        // `expires <= 0` is the CDP session-cookie sentinel, never a stored expiry.
        (cookie.expires === undefined || cookie.expires <= 0 || cookie.expires > now),
    )
    .sort((a, b) => (b.path || "/").length - (a.path || "/").length)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

const sameCookie = (a: SessionCookie, b: SessionCookie) =>
  a.name === b.name &&
  a.path === b.path &&
  a.domain.replace(/^\./, "").toLowerCase() === b.domain.replace(/^\./, "").toLowerCase();

/** Whether the request host may set a cookie for `domain` (RFC 6265 §5.3): equal, or a
 * subdomain of it. An IP request host only ever matches itself. */
function domainAllowed(host: string, domain: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return host === domain;
  return host === domain || host.endsWith("." + domain);
}

interface ParsedSetCookie {
  cookie: SessionCookie;
  maxAge?: number;
  expires?: number;
}

/**
 * One `Set-Cookie` header parsed per RFC 6265 §5.2, or undefined when the header must be
 * ignored: no `=` in the pair, an empty name, a `Domain` the request host does not domain-match,
 * or a broken `__Host-`/`__Secure-` prefix rule. `Max-Age` wins over `Expires` (§5.2.2).
 */
/**
 * The attributes half of a Set-Cookie (§5.2): folds Domain/Path/Secure/HttpOnly and the two
 * expiry clocks into the cookie. Undefined only when Domain is one the request host may not
 * set cookies for. SameSite and unknown attributes never affect storage here.
 */
function applySetCookieAttributes(
  cookie: SessionCookie,
  host: string,
  attributes: readonly string[],
): { maxAge?: number; expires?: number } | undefined {
  const expiry: { maxAge?: number; expires?: number } = {};
  for (const attribute of attributes) {
    const eq = attribute.indexOf("=");
    const key = (eq < 0 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
    const val = eq < 0 ? "" : attribute.slice(eq + 1).trim();
    if (!applySetCookieAttribute(cookie, host, key, val, expiry)) return undefined;
  }
  return expiry;
}

function applyDomainAttribute(cookie: SessionCookie, host: string, val: string): boolean {
  if (!val) return true;
  const domain = val.replace(/^\./, "").toLowerCase();
  if (!domainAllowed(host, domain)) return false;
  cookie.domain = domain;
  cookie.hostOnly = false;
  return true;
}

/** One attribute folded in; false only for a Domain the request host may not set. */
function applySetCookieAttribute(
  cookie: SessionCookie,
  host: string,
  key: string,
  val: string,
  expiry: { maxAge?: number; expires?: number },
): boolean {
  if (key === "domain") return applyDomainAttribute(cookie, host, val);
  if (key === "path" && val.startsWith("/")) cookie.path = val;
  else if (key === "secure") cookie.secure = true;
  else if (key === "httponly") cookie.httpOnly = true;
  else if (key === "max-age" && /^-?\d+$/.test(val)) expiry.maxAge = Number(val);
  else if (key === "expires" && val) {
    const parsed = Date.parse(val) / 1000;
    if (Number.isFinite(parsed)) expiry.expires = parsed;
  }
  return true;
}

function prefixRefused(name: string, cookie: SessionCookie, secureChannel: boolean): boolean {
  if (/^__host-/i.test(name))
    return !(
      cookie.secure === true &&
      cookie.hostOnly === true &&
      cookie.path === "/" &&
      secureChannel
    );
  if (/^__secure-/i.test(name)) return !(cookie.secure === true && secureChannel);
  return false;
}

function cookiePair(
  header: string,
): { name: string; value: string; attributes: string[] } | undefined {
  const [pair = "", ...attributes] = header.split(";");
  const index = pair.indexOf("=");
  if (index <= 0) return undefined;
  const name = pair.slice(0, index).trim();
  if (!name || /[\s;,=]/.test(name)) return undefined;
  let value = pair.slice(index + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  return { name, value, attributes };
}

export function parseSetCookie(
  header: string,
  requestUrl: string,
  nowSeconds?: number,
): ParsedSetCookie | undefined {
  const target = new URL(requestUrl);
  const host = target.hostname.toLowerCase();
  const parsedPair = cookiePair(header);
  if (!parsedPair) return undefined;
  const { name, value, attributes } = parsedPair;
  const cookie: SessionCookie = {
    name,
    value,
    domain: host,
    path: cookieDefaultPath(target.pathname || "/"),
    hostOnly: true,
  };
  const applied = applySetCookieAttributes(cookie, host, attributes);
  if (!applied) return undefined;
  const { maxAge, expires } = applied;
  const secureChannel =
    target.protocol === "https:" || host === "localhost" || host === "127.0.0.1";
  if (prefixRefused(name, cookie, secureChannel)) return undefined;
  const expiry = maxAge !== undefined ? (nowSeconds ?? Date.now() / 1000) + maxAge : expires;
  if (expiry !== undefined) cookie.expires = expiry;
  return { cookie, maxAge, expires };
}

/**
 * Applies Set-Cookie headers so a session keeps working as the site rotates cookies. An
 * already-expired cookie (past `Expires`, or `Max-Age <= 0`) deletes the stored one instead
 * of being kept (§5.3).
 */
export function storeSetCookies(
  session: SessionFile,
  url: string,
  headers: string[],
  nowSeconds?: number,
): void {
  const now = nowSeconds ?? Date.now() / 1000;
  for (const header of headers) {
    const parsed = parseSetCookie(header, url, now);
    if (!parsed) continue;
    const { cookie } = parsed;
    session.cookies = session.cookies.filter((existing) => !sameCookie(existing, cookie));
    if (cookie.expires !== undefined && cookie.expires <= now) continue;
    session.cookies.push(cookie);
  }
}

/**
 * A run-local RFC 6265 cookie jar: seeded from an exported session, mutated only in memory for
 * this run. Redirect chains rotate cookies inside the run; nothing leaks back into the caller's
 * session object or into another run's jar.
 */
export class RunCookieJar {
  private file: SessionFile;

  constructor(session?: SessionFile) {
    this.file = session
      ? structuredClone(session)
      : { site: "", savedAt: new Date().toISOString(), cookies: [] };
  }

  /** Re-seeds the jar (a renewed exported session), dropping this run's rotations. */
  useSession(session: SessionFile): void {
    this.file = structuredClone(session);
  }

  header(url: string, nowSeconds?: number): string {
    return cookieHeader(this.file, url, nowSeconds);
  }

  store(url: string, headers: readonly string[], nowSeconds?: number): void {
    storeSetCookies(this.file, url, [...headers], nowSeconds);
  }

  cookie(name: string): SessionCookie | undefined {
    return this.file.cookies.find((cookie) => cookie.name === name);
  }

  /** A snapshot of the jar's cookies, for session-derived headers (XSRF and friends). */
  cookies(): SessionCookie[] {
    return structuredClone(this.file.cookies);
  }
}

/** Browser code that reads the session for a list of origins from one of the site's tabs. */
export function sessionExportExpression(): string {
  return `(async () => ({
    userAgent: navigator.userAgent,
    language: navigator.languages.join(','),
    origin: location.origin,
    localStorage: Object.fromEntries(Object.entries(localStorage)),
    sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
  }))()`;
}
