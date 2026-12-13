// A session exported from the user's browser (only when they ask for it): cookies for the
// site's origins plus web storage, so calls can run from Node without a browser.
//
// Copied from site-to-api (`src/runtime/session.ts`) so browser-crawl can stand alone. The file
// format is site-to-api's `~/.site-to-api/sites/<site>/session.json`.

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
  userAgent?: string;
  language?: string;
  cookies: SessionCookie[];
  /** By origin. */
  localStorage?: Record<string, Record<string, string>>;
  sessionStorage?: Record<string, Record<string, string>>;
}

/**
 * RFC 6265 §5.1.3 domain matching, kept in step with site-mapper's session module: a host-only
 * cookie matches just its exact host; a domain cookie (`hostOnly: false`) also covers
 * subdomains; CDP cookies have no `hostOnly` field, so the leading dot is the only signal there.
 */
function domainMatches(host: string, domain: string, hostOnly?: boolean): boolean {
  const bare = domain.replace(/^\./, "").toLowerCase();
  const name = host.toLowerCase();
  if (hostOnly === true) return name === bare;
  if (hostOnly === false) return name === bare || name.endsWith("." + bare);
  if (!domain.startsWith(".")) return name === bare;
  return name === bare || name.endsWith("." + bare);
}

/** RFC 6265 §5.1.4 path matching (see site-mapper's session module). */
function cookiePathMatches(requestPath: string, cookiePath: string): boolean {
  const path = requestPath || "/";
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || path[cookiePath.length] === "/";
}

export function cookieHeader(session: SessionFile, url: string): string {
  const target = new URL(url);
  const now = Date.now() / 1000;
  return session.cookies
    .filter(
      (cookie) =>
        domainMatches(target.hostname, cookie.domain, cookie.hostOnly) &&
        cookiePathMatches(target.pathname || "/", cookie.path || "/") &&
        (!cookie.secure ||
          target.protocol === "https:" ||
          target.hostname === "localhost" ||
          target.hostname === "127.0.0.1") &&
        (cookie.expires === undefined || cookie.expires <= 0 || cookie.expires > now),
    )
    .sort((a, b) => (b.path || "/").length - (a.path || "/").length)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}
