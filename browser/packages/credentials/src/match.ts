// Hosts as sign-in sees them. The host always comes from the tab's real address, never from the
// agent, so a look-alike page can never be handed another site's password.
//
// Vault binding is by registrable domain (eTLD+1, the Public Suffix List entry plus one label),
// not by exact host: a login saved for example.com serves www.example.com and app.example.com.
// Multi-label suffixes stay whole, so toolkit.co.uk and evil.co.uk are different sites (a naive
// last-two-labels rule would hand evil.co.uk toolkit.co.uk's password). Private suffixes count
// too (foo.github.io is its own site, never bar.github.io's). Where there is no registrable
// domain — an IP address, localhost or a subdomain of it, a bare public suffix such as co.uk,
// or a single label — binding falls back to the exact host, which can never widen to a neighbour.
// Matching is host-level only: scheme and path do not widen or narrow it (hostOf already limited
// hosts to http/https pages), so a saved host never matches a different registrable domain.
import { parse } from "tldts";

export function hostOf(value: string): string | undefined {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : "https://" + value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.hostname.toLowerCase().replace(/^www\./, "") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The registrable domain (eTLD+1) of a host or URL, or undefined when the host has none
 * (IP, localhost, a public suffix itself, a single label). `www.` is stripped first, matching
 * hostOf, so www.example.com and example.com share a registrable domain.
 */
export function registrableDomainOf(value: string): string | undefined {
  const host = hostOf(value);
  if (!host) return undefined;
  if (host === "localhost" || host.endsWith(".localhost")) return undefined;
  try {
    const parsed = parse(host, { allowPrivateDomains: true });
    return parsed.isIp ? undefined : (parsed.domain ?? undefined);
  } catch {
    return undefined;
  }
}

/**
 * Whether a saved host may sign in on pageHost: the two share a registrable domain, or — where
 * either has none — the hosts are exactly equal. A saved bare suffix (co.uk) therefore matches
 * only itself, never the sites under it.
 */
export function sameSite(savedHost: string, pageHost: string): boolean {
  const saved = hostOf(savedHost);
  const page = hostOf(pageHost);
  if (!saved || !page) return false;
  if (saved === page) return true;
  const savedDomain = registrableDomainOf(saved);
  const pageDomain = registrableDomainOf(page);
  return savedDomain !== undefined && savedDomain === pageDomain;
}
