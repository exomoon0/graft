// Public HTTPS base URL for live hand-off links behind Tailscale Serve or a reverse proxy.
// The relay still listens on loopback/private bind; this base only shapes the printed link and
// the accepted Host/path so WebAuthn/Touch ID relay and password-manager autofill run in a
// secure context instead of plain http://100.x:port. No credentials, query or fragment.

export interface HandoffPublicBase {
  /** Normalized origin plus optional path prefix, no trailing slash. */
  readonly url: string;
  /** Lowercase URL host (including a non-default port, when present). */
  readonly host: string;
  readonly protocol: "http:" | "https:";
  readonly pathPrefix: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function invalid(message: string): Error {
  return new Error(`HANDOFF_PUBLIC_URL_INVALID: ${message}`);
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function assertNoDotSegments(value: string): void {
  const afterScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const slash = afterScheme.indexOf("/");
  const rawPath = slash >= 0 ? (afterScheme.slice(slash).split(/[?#]/)[0] ?? "") : "";
  for (const segment of rawPath.split("/")) {
    const decoded = decodedSegment(segment);
    if (decoded === "." || decoded === "..")
      throw invalid("the path prefix must be a plain path without dot segments");
  }
}

function normalizePathPrefix(pathname: string): string {
  if (!pathname || pathname === "/") return "";
  if (pathname.includes("\\")) throw invalid("the path must use forward slashes");
  const trimmed = pathname.replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!trimmed.startsWith("/")) throw invalid("the path prefix must start with /");
  for (const segment of trimmed.slice(1).split("/")) {
    if (!segment || segment === "." || segment === "..")
      throw invalid("the path prefix must be a plain path without dot segments");
  }
  return trimmed;
}

function assertPublicShape(url: URL): void {
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw invalid("only http(s) URLs are supported");
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))
    throw invalid("use https:// for a public hand-off link (http is allowed only on loopback)");
  if (url.username || url.password) throw invalid("the URL must not carry a user name or password");
  if (url.search || url.hash) throw invalid("the URL must not carry a query or fragment");
}

/** Parses and validates a public hand-off base URL; undefined/empty means not configured. */
export function parseHandoffPublicUrl(raw: string | undefined): HandoffPublicBase | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  if (/\s/.test(value)) throw invalid("the URL must not contain whitespace");
  assertNoDotSegments(value);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("use an https:// base URL (for example https://host.tailnet.ts.net)");
  }
  assertPublicShape(url);
  const pathPrefix = normalizePathPrefix(url.pathname);
  return {
    url: `${url.origin}${pathPrefix}`,
    host: url.host.toLowerCase(),
    protocol: url.protocol === "https:" ? "https:" : "http:",
    pathPrefix,
  };
}

export function normalizeHandoffPublicUrl(raw: string | undefined): string | undefined {
  return parseHandoffPublicUrl(raw)?.url;
}

export function hostMatchesPublicBase(hostHeader: string, base: HandoffPublicBase): boolean {
  const host = hostHeader.trim().toLowerCase();
  if (!host) return false;
  if (host === base.host) return true;
  const url = new URL(base.url);
  const defaultPort = base.protocol === "https:" ? "443" : "80";
  return host === `${url.hostname.toLowerCase()}:${defaultPort}`;
}

/**
 * Extracts the one-time token from a hand-off path. The public URL may carry a reverse-proxy
 * path prefix; proxies either preserve it or strip it before forwarding, so both spellings are
 * accepted, but an unrelated prefix is refused.
 */
export function handoffTokenFromPath(
  pathname: string,
  prefixes: readonly string[],
): string | undefined {
  const match = /^(.*)\/handoff\/([A-Za-z0-9_-]{1,200})$/.exec(pathname);
  if (!match) return undefined;
  const prefix = (match[1] ?? "").replace(/\/+$/, "");
  if (prefix && !prefixes.includes(prefix)) return undefined;
  return match[2];
}

/** Extracts a unified card action path: `/handoff/<token>/action` (same prefix rules). */
export function handoffActionFromPath(
  pathname: string,
  prefixes: readonly string[],
): { token: string; action: "action" } | undefined {
  const match = /^(.*)\/handoff\/([A-Za-z0-9_-]{1,200})\/action$/.exec(pathname);
  if (!match) return undefined;
  const prefix = (match[1] ?? "").replace(/\/+$/, "");
  if (prefix && !prefixes.includes(prefix)) return undefined;
  return { token: match[2] ?? "", action: "action" };
}

/** Extracts an instant kill-switch revoke path: `/handoff/<token>/revoke` (same prefix rules). */
export function handoffRevokeFromPath(
  pathname: string,
  prefixes: readonly string[],
): { token: string; action: "revoke" } | undefined {
  const match = /^(.*)\/handoff\/([A-Za-z0-9_-]{1,200})\/revoke$/.exec(pathname);
  if (!match) return undefined;
  const prefix = (match[1] ?? "").replace(/\/+$/, "");
  if (prefix && !prefixes.includes(prefix)) return undefined;
  return { token: match[2] ?? "", action: "revoke" };
}
