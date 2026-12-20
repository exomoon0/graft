// Host and domain scoping for cookie sync. A requested --domain covers that host, its
// subdomains, and domain cookies on a parent domain that apply to it. Unrelated hosts never
// match; wildcards are refused instead of widening the copy.

const HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Normalises a host, host:port or http(s) URL to one lowercase host name. */
export function normalizeCookieDomain(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error("--domain needs a host name.");
  if (/[*\s@]/.test(raw))
    throw new Error("--domain must name one concrete host without a wildcard or whitespace.");
  const withoutDot = raw.replace(/^\.+/, "");
  if (!withoutDot) throw new Error("--domain needs a host name.");
  let url: URL;
  try {
    url = new URL(withoutDot.includes("://") ? withoutDot : `https://${withoutDot}`);
  } catch {
    throw new Error(`--domain is not a host name: ${JSON.stringify(input)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("--domain must be a host name or http(s) URL.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || (!host.startsWith("[") && !HOST_PATTERN.test(host)))
    throw new Error(`--domain is not a host name: ${JSON.stringify(input)}`);
  return host;
}

/** Normalises and deduplicates requested domains in first-seen order. */
export function expandCookieDomains(inputs: readonly string[]): string[] {
  const domains: string[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const domain = normalizeCookieDomain(input);
    if (seen.has(domain)) continue;
    seen.add(domain);
    domains.push(domain);
  }
  if (!domains.length) throw new Error("Give at least one --domain <host>.");
  return domains;
}

/**
 * Whether a Chrome cookie row's host_key belongs to a requested domain scope.
 * Host-only cookies match the exact host or a subdomain; leading-dot domain cookies also
 * match when they are a parent domain that applies to the requested host.
 */
export function cookieHostMatches(hostKey: string, domain: string): boolean {
  const raw = hostKey.trim().toLowerCase();
  if (!raw) return false;
  const host = raw.replace(/^\./, "");
  if (!host) return false;
  const exactOrSubdomain = host === domain || host.endsWith(`.${domain}`);
  if (!raw.startsWith(".")) return exactOrSubdomain;
  return exactOrSubdomain || domain.endsWith(`.${host}`);
}
