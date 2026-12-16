import { compileTester, regexBudget, PATTERN_LIMIT } from "@graft/location";
import type { CrawlOptions } from "./types.js";

// URL normalisation for deduplication, and the rules that decide which URLs a crawl follows.

const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid|_ga|_gl|ref_src|igshid|yclid)$/i;

/** One spelling per page: no fragment, no tracking parameters, sorted query, no default port. */
export function normalizeUrl(input: string, ignoreQuery: boolean | string[] = false): string {
  const url = new URL(input);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === "http:" && url.port === "80") ||
    (url.protocol === "https:" && url.port === "443")
  )
    url.port = "";
  if (ignoreQuery === true) url.search = "";
  else {
    const drop = new Set(Array.isArray(ignoreQuery) ? ignoreQuery : []);
    const params = [...url.searchParams].filter(([key]) => !TRACKING.test(key) && !drop.has(key));
    params.sort(([a], [b]) => a.localeCompare(b));
    url.search = new URLSearchParams(params).toString();
  }
  if (url.pathname !== "/" && url.pathname.endsWith("/"))
    url.pathname = url.pathname.replace(/\/+$/, "/");
  return url.href;
}

/** `/blog/**` style globs, or `re:` regexes. Patterns are bounded at 500 characters. */
export function patternToRegex(pattern: string): RegExp {
  if (typeof pattern !== "string" || pattern.length > PATTERN_LIMIT)
    throw new Error(`crawl pattern is over ${PATTERN_LIMIT} characters`);
  if (pattern.startsWith("re:")) return new RegExp(pattern.slice(3), "i");
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

type PatternMatcher = (text: string) => boolean;

/** Bounded pattern matcher: over-long, invalid or slow patterns never match or stall. */
function compilePatternMatcher(pattern: string): PatternMatcher {
  if (typeof pattern !== "string" || pattern.length > PATTERN_LIMIT) return () => false;
  const source = pattern.startsWith("re:") ? pattern.slice(3) : null;
  if (source !== null) {
    try {
      const test = compileTester(source, {
        flags: "i",
        label: "crawl pattern",
        inputLimit: 64 * 1024,
        budget: regexBudget(250),
      });
      let dead = false;
      return (text) => {
        if (dead) return false;
        try {
          return test(text);
        } catch {
          dead = true;
          return false;
        }
      };
    } catch {
      return () => false;
    }
  }
  try {
    const regex = patternToRegex(pattern);
    return (text) => regex.test(text);
  } catch {
    return () => false;
  }
}

/** The registrable-ish domain: the last two labels (three for common two-part suffixes). */
export function baseDomain(hostname: string): string {
  const parts = hostname.split(".");
  if (parts.length <= 2 || /^\d+$/.test(parts[parts.length - 1] ?? "")) return hostname;
  const twoPart =
    /^(co|com|org|net|gov|ac|edu)$/.test(parts[parts.length - 2] ?? "") &&
    (parts[parts.length - 1] ?? "").length === 2;
  return parts.slice(twoPart ? -3 : -2).join(".");
}

export class Scope {
  private readonly includes: PatternMatcher[];
  private readonly excludes: PatternMatcher[];
  private readonly hosts: Set<string>;
  private readonly prefixes: string[];

  constructor(
    start: string[],
    private readonly options: Pick<
      CrawlOptions,
      "include" | "exclude" | "matchFullUrl" | "subdomains" | "external" | "ignoreQuery" | "scope"
    >,
  ) {
    this.includes = (options.include ?? []).map(compilePatternMatcher);
    this.excludes = (options.exclude ?? []).map(compilePatternMatcher);
    this.hosts = new Set(start.map((url) => new URL(url).host));
    // Include patterns, other sites and `scope: "site"` all choose their own reach.
    const wide =
      options.scope === "site" ||
      !!options.external ||
      !!options.subdomains ||
      !!options.include?.length;
    this.prefixes = wide ? [] : start.map(startFolder);
  }

  private underStart(url: URL): boolean {
    if (!this.prefixes.length) return true;
    const here = url.origin + url.pathname;
    return this.prefixes.some((prefix) => here.startsWith(prefix) || here + "/" === prefix);
  }

  private onSite(url: URL): boolean {
    if (this.options.external) return true;
    if (this.hosts.has(url.host)) return true;
    if (!this.options.subdomains) return false;
    return [...this.hosts].some(
      (host) => baseDomain(url.hostname) === baseDomain(host.split(":")[0] ?? host),
    );
  }

  /** Why a URL is out of scope, or undefined when it should be crawled. */
  reject(input: string): string | undefined {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return "invalid URL";
    }
    if (!/^https?:$/.test(url.protocol)) return "not a web page";
    if (!this.onSite(url)) return "another site";
    if (!this.underStart(url)) return "outside the start path";
    const target = this.options.matchFullUrl ? url.href : url.pathname + url.search;
    const path = this.options.matchFullUrl ? url.href : url.pathname;
    // A pattern written as a whole URL (https://site/docs/**) is matched against the whole URL.
    const matches = (test: PatternMatcher) => test(target) || test(path) || test(url.href);
    if (this.includes.length && !this.includes.some(matches)) return "not included";
    if (this.excludes.some(matches)) return "excluded";
    return undefined;
  }
}

/** The folder a start URL sits in: `/docs/intro` → `/docs/`, `/docs/` → `/docs/`. */
export function startFolder(input: string): string {
  const url = new URL(input);
  return url.origin + url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
}

const BINARY =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|mp4|webm|mp3|wav|zip|gz|tgz|rar|7z|exe|dmg|iso|woff2?|ttf|css|js|mjs|map)(\?|$)/i;

/** Pages worth fetching: not images, scripts or archives. Documents (PDF, DOCX, XLSX) are kept. */
export function isFetchable(url: string): boolean {
  try {
    return !BINARY.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
