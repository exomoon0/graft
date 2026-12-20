// Dependency-free local ads-and-tracking filter engine. Parses standard filter-list syntax:
// network block rules (`||host^`, `*path*`, `$third-party`, `$script`, `$domain=`), exception rules
// (`@@...`), cosmetic hiding rules (`##selector`, `domain#@#selector`) and local replacement
// resources (`$redirect=noopjs`). The shipped seed list is parsed once and cached locally on first
// enabled use; a failed/unavailable list leaves filtering off (fail open) instead of breaking pages.

export interface NetworkRuleOptions {
  thirdParty?: boolean;
  firstParty?: boolean;
  types: string[];
  includeDomains: string[];
  excludeDomains: string[];
  requestDomains: string[];
  excludeRequestDomains: string[];
  important: boolean;
  matchCase: boolean;
  redirect?: string;
}

export interface NetworkRule {
  line: string;
  exception: boolean;
  pattern: string;
  regex: RegExp;
  options: NetworkRuleOptions;
}

export interface CosmeticRule {
  line: string;
  exception: boolean;
  selector: string;
  domains: string[];
  excludeDomains: string[];
}

export interface AdBlockFilterSet {
  network: NetworkRule[];
  cosmetic: CosmeticRule[];
  sourceLines: number;
}

export interface AdBlockDecision {
  blocked: boolean;
  reason?:
    | "non-http"
    | "exception"
    | "page-exception"
    | "ad-domain"
    | "tracker-domain"
    | "third-party-path"
    | "network-rule"
    | "no-match";
  rule?: string;
  exception?: string;
  redirect?: string;
}

export const DNR_SUBRESOURCE_TYPES = [
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
] as const;

export const DNR_ALL_TYPES = ["main_frame", ...DNR_SUBRESOURCE_TYPES] as const;

const FILTER_TYPE_TO_DNR: Record<string, readonly string[]> = {
  document: ["main_frame"],
  subdocument: ["sub_frame"],
  stylesheet: ["stylesheet"],
  script: ["script"],
  image: ["image"],
  font: ["font"],
  object: ["object"],
  xmlhttprequest: ["xmlhttprequest"],
  ping: ["ping"],
  media: ["media"],
  websocket: ["websocket"],
  other: ["other", "csp_report", "webtransport", "webbundle"],
  popup: ["main_frame"],
};

const FILTER_TYPE_ALIASES: Record<string, string> = {
  css: "stylesheet",
  xhr: "xmlhttprequest",
  fetch: "xmlhttprequest",
  frame: "subdocument",
};

const KNOWN_TYPES = new Set(Object.keys(FILTER_TYPE_TO_DNR));
const KNOWN_OPTIONS = new Set([
  "third-party",
  "3p",
  "~third-party",
  "first-party",
  "1p",
  "~first-party",
  "important",
  "match-case",
  "domain",
  "from",
  "to",
  "redirect",
  "denyallow",
  ...KNOWN_TYPES,
  ...[...KNOWN_TYPES].map((type) => `~${type}`),
]);

/** Local replacement resources shipped with the extension, keyed by filter alias. */
export const REDIRECT_RESOURCES: Record<string, string> = {
  noopjs: "/adblock/noop.js",
  "noop.js": "/adblock/noop.js",
  nooptext: "/adblock/noop.txt",
  "noop.txt": "/adblock/noop.txt",
  noopgif: "/adblock/noop.gif",
  "1x1.gif": "/adblock/noop.gif",
};

/** The GRAFT_AD_BLOCK environment value when a host process provides one. */
export function adBlockEnvValue(
  env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env,
): string | undefined {
  return env?.GRAFT_AD_BLOCK;
}

/** True when GRAFT_AD_BLOCK asks for the opt-out (`0`, `false`, `off`, `no`). */
export function adBlockOptedOutByEnv(value: string | undefined): boolean {
  return value !== undefined && /^(0|false|off|no)$/i.test(value.trim());
}

/** True unless the stored setting explicitly disables it; env opt-out always wins. */
export function adBlockEnabled(stored: unknown, envValue = adBlockEnvValue()): boolean {
  if (adBlockOptedOutByEnv(envValue)) return false;
  return stored !== false;
}

const MULTI_LABEL_SUFFIXES = new Set([
  "ac.uk",
  "co.in",
  "co.jp",
  "co.kr",
  "co.nz",
  "co.uk",
  "co.za",
  "com.ar",
  "com.au",
  "com.br",
  "com.cn",
  "com.hk",
  "com.mx",
  "com.sg",
  "com.tr",
  "com.tw",
  "gov.uk",
  "net.au",
  "org.au",
  "org.uk",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patternToRegex(pattern: string, matchCase: boolean): RegExp | undefined {
  if (!pattern || pattern.length > 800) return undefined;
  let body = pattern;
  let prefix = "";
  let suffix = "";
  if (body.startsWith("||")) {
    prefix = "^(?:[a-z][a-z0-9+.-]*:)?\\/\\/(?:[^\\/?#]*\\.)?";
    body = body.slice(2);
  } else if (body.startsWith("|")) {
    prefix = "^";
    body = body.slice(1);
  }
  if (body.endsWith("|")) {
    suffix = "$";
    body = body.slice(0, -1);
  }
  let source = "";
  for (const char of body) {
    if (char === "*") source += ".*";
    else if (char === "^") source += "(?:[^a-z0-9_.\\-%]|$)";
    else source += escapeRegExp(char);
  }
  try {
    return new RegExp(prefix + source + suffix, matchCase ? "" : "i");
  } catch {
    return undefined;
  }
}

function parseDomains(raw: string): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const part of raw.split(/[|,]/)) {
    const value = part.trim().toLowerCase().replace(/^\.+/, "");
    if (!value) continue;
    if (value.startsWith("~")) {
      const domain = value.slice(1);
      if (domain) exclude.push(domain);
    } else include.push(value);
  }
  return { include, exclude };
}

interface ParsedOptions {
  thirdParty?: boolean;
  firstParty?: boolean;
  types: string[];
  includeDomains: string[];
  excludeDomains: string[];
  requestDomains: string[];
  excludeRequestDomains: string[];
  important: boolean;
  matchCase: boolean;
  redirect?: string;
}

function parseOptions(raw: string | undefined): ParsedOptions | null {
  const parsed: ParsedOptions = {
    types: [],
    includeDomains: [],
    excludeDomains: [],
    requestDomains: [],
    excludeRequestDomains: [],
    important: false,
    matchCase: false,
  };
  if (!raw) return parsed;
  for (const token of raw.split(",")) {
    const option = token.trim();
    if (!option) continue;
    const negated = option.startsWith("~");
    const name = negated ? option.slice(1) : option;
    const eq = name.indexOf("=");
    const key = (eq === -1 ? name : name.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? undefined : name.slice(eq + 1);
    if (!KNOWN_OPTIONS.has(key) && !KNOWN_OPTIONS.has(negated ? `~${key}` : key)) return null;
    if (key === "third-party" || key === "3p") {
      parsed.thirdParty = !negated;
      if (negated) parsed.firstParty = true;
      continue;
    }
    if (key === "first-party" || key === "1p") {
      parsed.firstParty = !negated;
      if (negated) parsed.thirdParty = true;
      continue;
    }
    if (key === "important") {
      if (!negated) parsed.important = true;
      continue;
    }
    if (key === "match-case") {
      if (!negated) parsed.matchCase = true;
      continue;
    }
    if (key === "domain" || key === "from") {
      if (!value) return null;
      const domains = parseDomains(value);
      parsed.includeDomains.push(...domains.include);
      parsed.excludeDomains.push(...domains.exclude);
      continue;
    }
    if (key === "to") {
      if (!value) return null;
      const destinations = parseDomains(value);
      parsed.requestDomains.push(...destinations.include);
      parsed.excludeRequestDomains.push(...destinations.exclude);
      continue;
    }
    if (key === "denyallow") {
      if (!value) return null;
      const denies = parseDomains(value);
      parsed.excludeRequestDomains.push(...denies.include);
      continue;
    }
    if (key === "redirect") {
      if (negated || !value) return null;
      parsed.redirect = value;
      continue;
    }
    if (KNOWN_TYPES.has(key)) {
      if (negated) return null;
      const canonical = FILTER_TYPE_ALIASES[key] ?? key;
      if (!parsed.types.includes(canonical)) parsed.types.push(canonical);
      continue;
    }
    return null;
  }
  if (parsed.thirdParty && parsed.firstParty) return null;
  return parsed;
}

function validCosmeticSelector(selector: string): boolean {
  if (!selector || selector.length > 500) return false;
  return !/[{};<>\n\r]|\/\*|\*\//.test(selector);
}

/** Parses a filter list text without throwing; malformed lines are skipped safely. */
export function parseFilterList(text: string): AdBlockFilterSet {
  const network: NetworkRule[] = [];
  const cosmetic: CosmeticRule[] = [];
  const lines = typeof text === "string" ? text.split(/\r?\n/) : [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("!") || (line.startsWith("[") && line.endsWith("]"))) continue;
    const cosmeticMarker = line.includes("#@#") ? "#@#" : line.includes("##") ? "##" : undefined;
    if (cosmeticMarker) {
      const index = line.indexOf(cosmeticMarker);
      const prefix = line.slice(0, index).trim();
      const selector = line.slice(index + cosmeticMarker.length).trim();
      if (!validCosmeticSelector(selector)) continue;
      if (prefix.includes("#") || prefix.includes("?")) continue;
      const domains: string[] = [];
      const excludeDomains: string[] = [];
      if (prefix) {
        for (const part of prefix.split(",")) {
          const item = part.trim().toLowerCase();
          if (!item) continue;
          if (item.startsWith("~")) excludeDomains.push(item.slice(1).replace(/^\.+/, ""));
          else domains.push(item.replace(/^\.+/, ""));
        }
      }
      cosmetic.push({
        line,
        exception: cosmeticMarker === "#@#",
        selector,
        domains,
        excludeDomains,
      });
      continue;
    }
    if (/[#](\?|%|\$|@\$)/.test(line) || line.includes("#$#")) continue;
    let exception = false;
    let body = line;
    if (body.startsWith("@@")) {
      exception = true;
      body = body.slice(2);
    }
    let pattern = body;
    let optionText: string | undefined;
    const dollar = body.lastIndexOf("$");
    if (dollar > 0) {
      pattern = body.slice(0, dollar);
      optionText = body.slice(dollar + 1);
    }
    if (!pattern) continue;
    const options = parseOptions(optionText);
    if (!options) continue;
    const regex = patternToRegex(pattern, options.matchCase);
    if (!regex) continue;
    network.push({
      line,
      exception,
      pattern,
      regex,
      options: {
        ...(options.thirdParty !== undefined ? { thirdParty: options.thirdParty } : {}),
        ...(options.firstParty !== undefined ? { firstParty: options.firstParty } : {}),
        types: options.types,
        includeDomains: options.includeDomains,
        excludeDomains: options.excludeDomains,
        requestDomains: options.requestDomains,
        excludeRequestDomains: options.excludeRequestDomains,
        important: options.important,
        matchCase: options.matchCase,
        ...(options.redirect ? { redirect: options.redirect } : {}),
      },
    });
  }
  return { network, cosmetic, sourceLines: lines.length };
}

export function hostOfRequest(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
  } catch {
    return undefined;
  }
}

function hostMatches(host: string, domains: readonly string[]): boolean {
  const lower = host.toLowerCase();
  return domains.some((domain) => lower === domain || lower.endsWith("." + domain));
}

function registrableDomain(host: string): string {
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join(".");
  return MULTI_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

export function isThirdPartyRequest(requestHost: string, pageHost: string | undefined): boolean {
  if (!pageHost) return true;
  if (requestHost === pageHost) return false;
  return registrableDomain(requestHost) !== registrableDomain(pageHost);
}

function domainOptionMatches(rule: NetworkRuleOptions, pageHost: string | undefined): boolean {
  if (!rule.includeDomains.length && !rule.excludeDomains.length) return true;
  if (!pageHost) return false;
  if (rule.includeDomains.length && !hostMatches(pageHost, rule.includeDomains)) return false;
  if (rule.excludeDomains.length && hostMatches(pageHost, rule.excludeDomains)) return false;
  return true;
}

function destinationOptionMatches(rule: NetworkRuleOptions, requestHost: string): boolean {
  if (!rule.requestDomains.length && !rule.excludeRequestDomains.length) return true;
  if (rule.requestDomains.length && !hostMatches(requestHost, rule.requestDomains)) return false;
  if (rule.excludeRequestDomains.length && hostMatches(requestHost, rule.excludeRequestDomains))
    return false;
  return true;
}

function requestTypeMatches(rule: NetworkRuleOptions, requestType: string | undefined): boolean {
  if (!rule.types.length) return true;
  if (!requestType) return false;
  const mapped = FILTER_TYPE_ALIASES[requestType.toLowerCase()] ?? requestType.toLowerCase();
  return rule.types.includes(mapped);
}

function partyMatches(
  rule: NetworkRuleOptions,
  requestHost: string,
  pageHost: string | undefined,
): boolean {
  const thirdParty = isThirdPartyRequest(requestHost, pageHost);
  if (rule.thirdParty && !thirdParty) return false;
  if (rule.firstParty && thirdParty) return false;
  return true;
}

function ruleMatchesUrl(
  rule: NetworkRule,
  url: string,
  requestHost: string,
  pageHost: string | undefined,
  requestType?: string,
): boolean {
  if (!rule.regex.test(url)) return false;
  if (!partyMatches(rule.options, requestHost, pageHost)) return false;
  if (!domainOptionMatches(rule.options, pageHost)) return false;
  if (!destinationOptionMatches(rule.options, requestHost)) return false;
  if (!requestTypeMatches(rule.options, requestType)) return false;
  return true;
}

function exceptionAllowsPage(rule: NetworkRule, pageUrl: string, pageHost: string): boolean {
  if (!rule.exception) return false;
  if (rule.options.types.length && !rule.options.types.includes("document")) return false;
  if (!rule.regex.test(pageUrl)) return false;
  if (!domainOptionMatches(rule.options, pageHost)) return false;
  if (rule.options.thirdParty) return false;
  return true;
}

/** Decides one network request against a parsed filter set. Exceptions win over block rules. */
export function shouldBlockRequest(
  url: string,
  pageUrl?: string,
  filter?: AdBlockFilterSet,
  requestType?: string,
): AdBlockDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { blocked: false, reason: "non-http" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { blocked: false, reason: "non-http" };
  }
  if (!filter || (!filter.network.length && !filter.cosmetic.length)) {
    return { blocked: false, reason: "no-match" };
  }
  const requestHost = parsed.hostname.toLowerCase();
  let pageHost: string | undefined;
  if (pageUrl) {
    try {
      const page = new URL(pageUrl);
      if (page.protocol === "http:" || page.protocol === "https:")
        pageHost = page.hostname.toLowerCase();
    } catch {
      pageHost = undefined;
    }
  }
  let blockedRule: NetworkRule | undefined;
  let exceptionRule: NetworkRule | undefined;
  const blockRank = (rule: NetworkRule): number =>
    rule.options.important ? 3 : rule.options.redirect ? 2 : 1;
  for (const rule of filter.network) {
    if (!ruleMatchesUrl(rule, url, requestHost, pageHost, requestType)) continue;
    if (rule.exception) {
      if (!exceptionRule || rule.options.important) exceptionRule = rule;
    } else if (!blockedRule || blockRank(rule) > blockRank(blockedRule)) {
      blockedRule = rule;
    }
  }
  if (pageUrl && pageHost) {
    for (const rule of filter.network) {
      if (exceptionAllowsPage(rule, pageUrl, pageHost)) {
        return { blocked: false, reason: "page-exception", exception: rule.line };
      }
    }
  }
  if (exceptionRule && !(blockedRule?.options.important && !exceptionRule.options.important)) {
    return { blocked: false, reason: "exception", exception: exceptionRule.line };
  }
  if (!blockedRule) return { blocked: false, reason: "no-match" };
  const redirect = blockedRule.options.redirect
    ? REDIRECT_RESOURCES[blockedRule.options.redirect.toLowerCase()]
    : undefined;
  return {
    blocked: true,
    reason: "network-rule",
    rule: blockedRule.line,
    ...(redirect ? { redirect } : {}),
  };
}

function cosmeticApplies(rule: CosmeticRule, host: string): boolean {
  if (rule.domains.length && !hostMatches(host, rule.domains)) return false;
  if (rule.excludeDomains.length && hostMatches(host, rule.excludeDomains)) return false;
  return true;
}

/** CSS selectors that hide cosmetic-filtered elements on one page. */
export function cosmeticSelectorsForPage(pageUrl: string, filter: AdBlockFilterSet): string[] {
  const host = hostOfRequest(pageUrl);
  if (!host) return [];
  const excluded = new Set(
    filter.cosmetic
      .filter((rule) => rule.exception && cosmeticApplies(rule, host))
      .map((rule) => rule.selector),
  );
  const selectors = new Set<string>();
  for (const rule of filter.cosmetic) {
    if (rule.exception || excluded.has(rule.selector) || !cosmeticApplies(rule, host)) continue;
    selectors.add(rule.selector);
  }
  return [...selectors];
}

/** The CSS injected to hide cosmetic-filtered elements on a page. */
export function cosmeticCssForPage(pageUrl: string, filter: AdBlockFilterSet): string {
  return cosmeticSelectorsForPage(pageUrl, filter)
    .map((selector) => `${selector} { display: none !important; }`)
    .join("\n");
}

/**
 * A small isolated-world/new-document script that applies cosmetic hiding on every navigation
 * without exposing the filter list to the page.
 */
export function cosmeticScriptSource(filter: AdBlockFilterSet): string {
  const rules = filter.cosmetic.map((rule) => ({
    selector: rule.selector,
    exception: rule.exception,
    domains: rule.domains,
    excludeDomains: rule.excludeDomains,
  }));
  return `(() => {
  try {
    const rules = ${JSON.stringify(rules)};
    const host = location.hostname.toLowerCase();
    const matches = (host, domain) => host === domain || host.endsWith("." + domain);
    const applies = (rule) => {
      if (rule.domains.length && !rule.domains.some((d) => matches(host, d))) return false;
      if (rule.excludeDomains.length && rule.excludeDomains.some((d) => matches(host, d))) return false;
      return true;
    };
    const excluded = new Set(rules.filter((r) => r.exception && applies(r)).map((r) => r.selector));
    const selectors = [...new Set(rules.filter((r) => !r.exception && !excluded.has(r.selector) && applies(r)).map((r) => r.selector))];
    if (!selectors.length) return;
    const apply = () => {
      try {
        const root = document.head || document.documentElement;
        if (!root) return false;
        const css = selectors.map((selector) => selector + " { display: none !important; }").join("\\n");
        let style = document.getElementById("__ab_style");
        if (!style) {
          style = document.createElement("style");
          style.id = "__ab_style";
          root.appendChild(style);
        }
        if (style.textContent !== css) style.textContent = css;
        return true;
      } catch (e) {
        return false;
      }
    };
    if (!apply()) document.addEventListener("DOMContentLoaded", apply, { once: true });
  } catch (e) {}
})();`;
}

export interface DnrConditionSpec {
  urlFilter?: string;
  isUrlFilterCaseSensitive?: boolean;
  domainType?: "firstParty" | "thirdParty";
  initiatorDomains?: string[];
  excludedInitiatorDomains?: string[];
  requestDomains?: string[];
  excludedRequestDomains?: string[];
  resourceTypes?: readonly string[];
  tabIds?: number[];
}

export interface DnrRuleSpec {
  priority: number;
  action: {
    type: "block" | "allow" | "redirect";
    redirect?: { extensionPath: string };
  };
  condition: DnrConditionSpec;
}

function dnrResourceTypes(rule: NetworkRule): readonly string[] {
  if (!rule.options.types.length) return [...DNR_ALL_TYPES];
  const types = new Set<string>();
  for (const type of rule.options.types)
    for (const mapped of FILTER_TYPE_TO_DNR[type] ?? []) types.add(mapped);
  return types.size ? [...types] : [...DNR_ALL_TYPES];
}

/** Translates parsed network rules into Chrome session rule specs (cosmetic rules are injected). */
export function adBlockDnrRules(filter: AdBlockFilterSet, tabIds?: number[]): DnrRuleSpec[] {
  const rules: DnrRuleSpec[] = [];
  for (const rule of filter.network) {
    if (!rule.pattern || rule.pattern.length > 800) continue;
    const condition: DnrConditionSpec = {
      urlFilter: rule.pattern,
      isUrlFilterCaseSensitive: rule.options.matchCase,
      resourceTypes: dnrResourceTypes(rule),
      ...(tabIds?.length ? { tabIds } : {}),
      ...(rule.options.includeDomains.length
        ? { initiatorDomains: rule.options.includeDomains }
        : {}),
      ...(rule.options.excludeDomains.length
        ? { excludedInitiatorDomains: rule.options.excludeDomains }
        : {}),
      ...(rule.options.requestDomains.length
        ? { requestDomains: rule.options.requestDomains }
        : {}),
      ...(rule.options.excludeRequestDomains.length
        ? { excludedRequestDomains: rule.options.excludeRequestDomains }
        : {}),
      ...(rule.options.thirdParty
        ? { domainType: "thirdParty" as const }
        : rule.options.firstParty
          ? { domainType: "firstParty" as const }
          : {}),
    };
    const redirectPath = rule.options.redirect
      ? REDIRECT_RESOURCES[rule.options.redirect.toLowerCase()]
      : undefined;
    const priority = rule.exception ? 100 : rule.options.important ? 150 : redirectPath ? 2 : 1;
    rules.push({
      priority,
      action: rule.exception
        ? { type: "allow" }
        : redirectPath
          ? { type: "redirect", redirect: { extensionPath: redirectPath } }
          : { type: "block" },
      condition,
    });
  }
  return rules;
}

export function emptyFilterSet(): AdBlockFilterSet {
  return { network: [], cosmetic: [], sourceLines: 0 };
}
