import type { Category, Exchange, NoiseReport, Overrides } from "./types.js";
import { compileTester, regexBudget } from "./bounded-regex.js";
import { isNoiseHost, readSegment } from "./request-words.js";
import { detectChallenge } from "./challenge.js";
import { responseJson } from "./infer/bodies.js";
import { softErrorReason } from "./runtime/outcome.js";

// Keeps the requests that make up a site's API and drops everything else, saying why.

const ANALYTICS_HOSTS = [
  "google-analytics.com",
  "analytics.google.com",
  "googletagmanager.com",
  "doubleclick.net",
  "googleadservices.com",
  "googlesyndication.com",
  "adservice.google.com",
  "connect.facebook.net",
  "facebook.com/tr",
  "segment.io",
  "segment.com",
  "api.segment.io",
  "cdn.segment.com",
  "mixpanel.com",
  "amplitude.com",
  "hotjar.com",
  "hotjar.io",
  "sentry.io",
  "ingest.sentry.io",
  "browser-intake-datadoghq.com",
  "datadoghq-browser-agent.com",
  "nr-data.net",
  "newrelic.com",
  "clarity.ms",
  "fullstory.com",
  "heapanalytics.com",
  "optimizely.com",
  "launchdarkly.com",
  "braze.com",
  "branch.io",
  "app.link",
  "appsflyer.com",
  "adjust.com",
  "analytics.tiktok.com",
  "px.ads.linkedin.com",
  "snap.licdn.com",
  "ads-twitter.com",
  "analytics.twitter.com",
  "ct.pinterest.com",
  "sc-static.net",
  "tr.snapchat.com",
  "bat.bing.com",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "quantserve.com",
  "scorecardresearch.com",
  "chartbeat.com",
  "chartbeat.net",
  "parsely.com",
  "cloudflareinsights.com",
  "onetrust.com",
  "cookielaw.org",
  "cookiebot.com",
  "trustarc.com",
  "usercentrics.eu",
  "m.stripe.network",
  "logrocket.io",
  "lr-ingest.io",
  "mouseflow.com",
  "crazyegg.com",
  "smartlook.com",
  "posthog.com",
  "plausible.io",
  "matomo.cloud",
  "rudderstack.com",
  "moengage.com",
  "clevertap-prod.com",
  "wzrkt.com",
  "webengage.com",
  "pubmatic.com",
  "rubiconproject.com",
  "adnxs.com",
  "casalemedia.com",
  "amazon-adsystem.com",
  "yandex.ru/metrika",
  "mc.yandex.ru",
  "tealium.com",
  "tiqcdn.com",
  "ensighten.com",
  "adobedtm.com",
  "omtrdc.net",
  "demdex.net",
  "everesttech.net",
  "2o7.net",
  "krxd.net",
  "bluekai.com",
  "rlcdn.com",
  "bidswitch.net",
  "openx.net",
  "3lift.com",
  "teads.tv",
  "bugsnag.com",
  "rollbar.com",
  "raygun.io",
  "trackjs.com",
  "speedcurve.com",
  "intercom.io",
  "intercomcdn.com",
  "zdassets.com",
  "zopim.com",
  "drift.com",
  "crisp.chat",
  "freshchat.com",
  "tawk.to",
  "livechatinc.com",
  "hs-analytics.net",
  "hs-banner.com",
  "hsforms.com",
  "fonts.googleapis.com",
  "gstatic.com",
  "recaptcha.net",
  "events.data.microsoft.com",
  "browser.events.data.msn.com",
  "pagead2.googlesyndication.com",
  "region1.google-analytics.com",
];

const BOT_DEFENSE = [
  /\/cdn-cgi\/(challenge-platform|rum|bm\/)/i,
  /recaptcha\/|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha/i,
  /perimeterx\.net|px-cdn\.net|px-cloud\.net|\/px\/[a-z0-9]+\/(xhr|init)/i,
  /datadome\.co|captcha-delivery\.com|\/akam\/\d+\/|kasada|\/149e9513-01fa-4fb0-aad4-566afd725d1b\//i,
  /\/__challenge_|\/\.well-known\/vercel\/security\/|awswaf\.com/i,
  /imperva|incapsula|_Incapsula_Resource|\/_sec\/cp_challenge|queue-it\.net/i,
];

const NOISE_PATHS =
  /\/(collect|beacons?|send-?beacon|track(ing)?|events?|log[-_]?events?|analytics|telemetry|metrics?|rum|pixel|ping|heartbeat|keep-?alive|log(s|ging|ger)?|gen_204|csi|csp-report|report-uri|sockjs-node|__webpack_hmr|hot-update[^/]*|stats|impressions?|clicks?|onecollector|otlp|sentry|captcha)(\/|$|\?|\.)/i;

// What a beacon says back: a bare acknowledgement, never data a caller could use.
const ACK_KEYS = new Set([
  "ok",
  "success",
  "status",
  "result",
  "message",
  "msg",
  "code",
  "received",
  "accepted",
  "queued",
  "error",
  "errors",
]);

// What an event batch sends: fields only analytics code puts in a body.
const EVENT_BODY =
  /"(events?|event_type|eventName|event_name|ts|timestamp|sid|session_id|batch|anonymousId|distinct_id|client_id)"/;

/**
 * An error-reporting or analytics SDK posting to the site's own origin: Sentry's
 * `/api/<project>/envelope/` with `sentry_version`, `sentry_key` and `sentry_client`, an event
 * batch to `/g/collect` or `/v1/track`, a session replay. These answer `{"id": "..."}`, so the
 * bare-acknowledgement rule never sees them, and their paths are generic, so the noise-path list
 * never does either. The fields say what they are; a site's real write never sends them.
 */
const TELEMETRY_FIELDS =
  /"(?:sentry_(?:version|key|client|transaction|sample_?rate)|writeKey|anonymousId|distinct_id)"\s*:/i;

/** The paths these SDKs post to, on any host: a first-party collector is still a collector. */
const TELEMETRY_PATHS =
  /(?:^|\/)(?:envelope|collect|telemetry|rum|ingest|track|batch|capture|decide|beacon)(?:\/|$|\?)/i;

/**
 * A single-segment random-hash beacon path: `/create` + a mixed-case alphanumeric suffix a human
 * endpoint is never named (LinkedIn's `createMjlkwOFyb0Pg`, `createTapiZovBqPqym2Gi`). The sole
 * segment, a `create` prefix, 10-32 suffix chars carrying upper, lower AND a digit: `createOrder`
 * (no digit) and `createItem42` (too short) are real endpoints and never match.
 */
const RANDOM_CREATE_SEGMENT = /^create([A-Za-z0-9]{10,32})$/;

export function isRandomCreateBeaconPath(pathname: string): boolean {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length !== 1) return false;
  const suffix = RANDOM_CREATE_SEGMENT.exec(segments[0] ?? "")?.[1];
  if (!suffix) return false;
  return /[a-z]/.test(suffix) && /[A-Z]/.test(suffix) && /[0-9]/.test(suffix);
}

const STATIC_FILE =
  /\.(js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|m4a|m4s|mpd|m3u8|ogg|pdf|zip|wasm)(\?|$)/i;

// Media manifests and segments, images, fonts, styles: content, never an operation.
const STATIC_MIME =
  /^(image\/|font\/|video\/|audio\/|text\/css|application\/(wasm|dash\+xml|vnd\.apple\.mpegurl|x-mpegurl))/i;

const STATIC_PATHS =
  /\/(_next\/static|static\/|assets\/|favicon|manifest\.json|robots\.txt|sw\.js|service-worker|\.well-known\/)/i;

const AUTH_PATHS =
  /\/(oauth2?|auth|token|refresh|session|login|signin|sign-in|csrf|xsrf)(\/|$|\?)/i;

// A search the page ran for the user: the site's own search often answers HTML, which is still
// the search operation an app wants (its results are on the page). Keep it like a JSON read.
const SEARCH_PATH = /(^|\/)(search|autocomplete|suggest|query|find|lookup)(\/|$)/i;
const SEARCH_PARAM = /^(q|query|term|search|searchterm|keyword|keywords|text|phrase)$/i;
const SEARCH_STEP = /\b(search|find|look ?up)\b/i;

function isSearchRequest(exchange: Exchange, url: URL): boolean {
  return (
    SEARCH_PATH.test(url.pathname) ||
    [...url.searchParams.keys()].some((name) => SEARCH_PARAM.test(name)) ||
    SEARCH_STEP.test(exchange.step ?? "")
  );
}

export interface Classified {
  exchange: Exchange;
  category: Category;
}

export interface FilterResult {
  kept: Classified[];
  noise: NoiseReport[];
}

export interface FilterOptions {
  include?: string[];
  exclude?: string[];
  origins?: string[];
  /** Learned or hand-added noise patterns (URL regexes). */
  noise?: string[];
}

function isJsonLike(exchange: Exchange): boolean {
  const mime = (
    exchange.responseMime ??
    exchange.responseHeaders["content-type"] ??
    ""
  ).toLowerCase();
  if (/json|graphql|xml|protobuf|grpc|x-ndjson/.test(mime)) return true;
  const body = exchange.responseBody?.trimStart() ?? "";
  return /^text\/plain/.test(mime) && (body.startsWith("{") || body.startsWith("["));
}

function isDocument(exchange: Exchange): boolean {
  if (exchange.resourceType === "document") return true;
  const mime = (
    exchange.responseMime ??
    exchange.responseHeaders["content-type"] ??
    ""
  ).toLowerCase();
  return !exchange.resourceType && exchange.method === "GET" && mime.includes("html");
}

/** A host whose first label says it only collects: telemetry.example.com, rum.example.net. */
const COLLECTOR_LABEL =
  /^(telemetry|metrics|events|log|logs|rum|stats|collector|beacon|insights|track(ing)?)$/i;

export function collectorHost(url: URL): boolean {
  const labels = url.hostname.split(".");
  return labels.length > 2 && COLLECTOR_LABEL.test(labels[0] ?? "");
}

function analyticsHost(url: URL): boolean {
  const target = url.hostname + url.pathname;
  if (isNoiseHost(url.hostname) || collectorHost(url)) return true;
  return ANALYTICS_HOSTS.some(
    (host) => target === host || target.startsWith(host) || target.includes("." + host),
  );
}

// URL patterns are compiled once per rebuild, not once per exchange: a fresh vm for every
// pattern and URL froze the daemon for seconds on big sites. A pattern that is invalid, or too
// slow once its budget for the whole rebuild runs out, is no match from then on: one bad pattern
// never aborts or stalls a whole site rebuild.
type Matcher = (href: string) => boolean;
const URL_LIMIT = 8 * 1024;

function compileUrlPattern(pattern: string): Matcher {
  let test: Matcher;
  try {
    test = compileTester(pattern, {
      flags: "i",
      label: "url pattern",
      inputLimit: URL_LIMIT,
      budget: regexBudget(250),
    });
  } catch {
    return () => false;
  }
  let dead = false;
  return (href) => {
    if (dead) return false;
    try {
      return test(href);
    } catch {
      dead = true;
      return false;
    }
  };
}

interface UrlMatchers {
  include: Matcher[];
  exclude: Matcher[];
  noise: Matcher[];
}

const compileAll = (patterns: string[] | undefined) => (patterns ?? []).map(compileUrlPattern);

function urlMatchers(options: FilterOptions): UrlMatchers {
  return {
    include: compileAll(options.include),
    exclude: compileAll(options.exclude),
    noise: compileAll([...new Set(options.noise ?? [])]),
  };
}

const matchesAny = (matchers: Matcher[], url: URL) => matchers.some((matches) => matches(url.href));

function transportReason(exchange: Exchange): string | undefined {
  if (exchange.method === "OPTIONS") return "CORS preflight";
  if (exchange.status >= 300 && exchange.status < 400) return "redirect";
  return exchange.status === 0 ? "failed or blocked" : undefined;
}

/** The page that made a request: its referer, or the script that sent it. */
function initiatorUrls(exchange: Exchange): URL[] {
  const urls = [exchange.pageUrl, exchange.initiator?.url, exchange.initiator?.stack?.[0]?.url];
  return urls.flatMap((href) => {
    try {
      return href ? [new URL(href)] : [];
    } catch {
      return [];
    }
  });
}

/**
 * A call to another host that the site's own page made and that answers with data is the
 * site's API too (a search service on its own domain): it is attributed to the site.
 */
function sitesOwnCall(exchange: Exchange, origins: string[]): boolean {
  const fromSite = initiatorUrls(exchange).some((page) =>
    origins.some((origin) => originMatches(page, origin)),
  );
  return fromSite && isUsefulResponse(exchange);
}

function optionReason(
  url: URL,
  options: FilterOptions,
  matchers: UrlMatchers,
  exchange?: Exchange,
): string | undefined {
  const origins = options.origins ?? [];
  const outside = origins.length > 0 && !origins.some((origin) => originMatches(url, origin));
  if (outside && !(exchange && sitesOwnCall(exchange, origins)))
    return "outside the allowed origins";
  if (matchers.include.length && !matchesAny(matchers.include, url))
    return "not matched by include";
  if (matchesAny(matchers.exclude, url)) return "matched by exclude";
  return matchesAny(matchers.noise, url) ? "learned noise" : undefined;
}

/**
 * Whether a response is usable evidence for learning an API. A failed request, a bot wall or
 * an error payload wrapped in 200 teaches an error shape, not what the site's API answers.
 */
function looksLikeRead(exchange: Exchange, url: URL): boolean {
  if (exchange.method === "GET" || exchange.method === "HEAD") return true;
  if (isSearchRequest(exchange, url)) return true;
  const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "");
  if (readSegment(last)) return true;
  const body = exchange.requestBody ?? "";
  return /"query"\s*:/.test(body) && !/"mutation"\s*:/.test(body);
}

function observedUrl(exchange: Exchange, url?: URL): URL | undefined {
  if (url) return url;
  try {
    return new URL(exchange.url);
  } catch {
    return undefined;
  }
}

function unusableBody(exchange: Exchange, status: number, text: string): string | undefined {
  const wall = detectChallenge({ status, headers: exchange.responseHeaders, text });
  if (wall) return `bot wall page (${wall.vendor})`;
  const json = responseJson(exchange);
  const soft = softErrorReason({
    status,
    headers: exchange.responseHeaders,
    ...(json !== undefined ? { json } : { text }),
  });
  return soft ? `error payload: ${soft}` : undefined;
}

/**
 * A failed or walled answer is not an eligible read, so it must not teach a read operation or
 * pollute its response schema. Writes stay captured so the page can still prove them later.
 */
export function responseObservation(exchange: Exchange, url?: URL): string | undefined {
  const target = observedUrl(exchange, url);
  const readLike = !target || looksLikeRead(exchange, target);
  if (exchange.status >= 400)
    return readLike ? `HTTP ${exchange.status} error response` : undefined;
  if (!readLike) return undefined;
  if (exchange.status < 200 || (exchange.status >= 300 && exchange.status !== 101))
    return undefined;
  const text = exchange.responseBody;
  return text ? unusableBody(exchange, exchange.status, text) : undefined;
}

/** Why an exchange is not part of the API, or undefined to keep it. */
function dropReason(
  exchange: Exchange,
  url: URL,
  options: FilterOptions,
  matchers: UrlMatchers,
): string | undefined {
  const reason = transportReason(exchange) ?? optionReason(url, options, matchers, exchange);
  if (reason) return reason;
  const observation = responseObservation(exchange, url);
  if (observation) return observation;
  if (analyticsHost(url)) return "analytics or ads";
  if (BOT_DEFENSE.some((pattern) => pattern.test(url.href))) return "bot defense";
  return staticReason(exchange, url);
}

function isStaticContent(exchange: Exchange, url: URL): boolean {
  if (STATIC_FILE.test(url.pathname) || STATIC_PATHS.test(url.pathname)) return true;
  const mime = (exchange.responseMime ?? exchange.responseHeaders["content-type"] ?? "").trim();
  return STATIC_MIME.test(mime);
}

function staticReason(exchange: Exchange, url: URL): string | undefined {
  const type = exchange.resourceType;
  if (
    type &&
    /^(script|stylesheet|image|font|media|manifest|texttrack|ping|cspviolationreport|preflight)$/.test(
      type,
    )
  )
    return `static ${type}`;
  if (isStaticContent(exchange, url)) return "static file";
  const stream =
    type === "eventsource" || type === "websocket" || !!exchange.frames || !!exchange.messages;
  if (!stream && isTelemetry(exchange, url)) return "telemetry";
  return undefined;
}

/** A body that only acknowledges ({"ok": true}, {"status": "accepted"}, [], {}). */
function isAckBody(body: string): boolean {
  if (body.length <= 2) return true;
  try {
    const value = JSON.parse(body) as unknown;
    if (Array.isArray(value)) return value.length === 0;
    if (!value || typeof value !== "object") return true;
    const keys = Object.keys(value);
    return keys.every((key) => ACK_KEYS.has(key.toLowerCase()));
  } catch {
    return false;
  }
}

function sentByBeacon(exchange: Exchange): boolean {
  return !!exchange.initiator?.stack?.some((frame) => /sendBeacon/i.test(frame.functionName));
}

/** A write with nothing to say back: no body, a 204, or a bare acknowledgement. */
function answersNothing(exchange: Exchange): boolean {
  if (exchange.status === 204) return true;
  return isAckBody(exchange.responseBody?.trim() ?? "");
}

/**
 * First-party metrics and beacons: sendBeacon calls, event batches with nothing to answer, the
 * usual /collect, /telemetry, /track paths, and an error-reporting or analytics SDK posting to the
 * site's own origin (Sentry's /api/<project>/envelope/). A real endpoint that happens to live at
 * an /events path answers with data and is kept; a fire-and-forget write is not an operation
 * anyone can call for its result.
 */
function ackTelemetry(body: string, onNoisePath: boolean, url: URL): boolean {
  return onNoisePath || EVENT_BODY.test(body) || TELEMETRY_PATHS.test(url.pathname);
}

function isRandomBeacon(exchange: Exchange, url: URL): boolean {
  if (exchange.method === "GET" || exchange.method === "HEAD") return false;
  if (!isRandomCreateBeaconPath(url.pathname)) return false;
  return answersNothing(exchange) || EVENT_BODY.test(exchange.requestBody ?? "");
}

export function isTelemetry(exchange: Exchange, url: URL): boolean {
  if (sentByBeacon(exchange) || collectorHost(url)) return true;
  const writes = exchange.method !== "GET" && exchange.method !== "HEAD";
  const onNoisePath = NOISE_PATHS.test(url.pathname);
  const body = exchange.requestBody ?? "";
  // An SDK's own fields never appear in a site's real write, whatever path it posts to.
  if (writes && TELEMETRY_FIELDS.test(body)) return true;
  // A random-hash beacon (see isRandomCreateBeaconPath): fire-and-forget, or an event-shaped body.
  if (isRandomBeacon(exchange, url)) return true;
  if (writes && answersNothing(exchange)) return ackTelemetry(body, onNoisePath, url);
  return onNoisePath && !isUsefulResponse(exchange);
}

/** Beacons answer with nothing; a real endpoint at a /events path answers with data. */
function isUsefulResponse(exchange: Exchange): boolean {
  const body = exchange.responseBody?.trim() ?? "";
  return exchange.status !== 204 && body.length > 20 && isJsonLike(exchange) && !isAckBody(body);
}

export function originMatches(url: URL, origin: string): boolean {
  if (origin.includes("://")) return url.origin === new URL(origin).origin;
  // "shop.example" covers its subdomains; "127.0.0.1:8080" names a host and port.
  const host = origin.includes(":") ? url.host : url.hostname;
  return host === origin || host.endsWith("." + origin);
}

function isStream(exchange: Exchange): boolean {
  const type = exchange.resourceType;
  return type === "websocket" || type === "eventsource" || !!exchange.frames || !!exchange.messages;
}

function categorize(exchange: Exchange, url: URL): Category | undefined {
  if (isStream(exchange)) return "channel";
  if (isDocument(exchange)) return "document";
  const type = exchange.resourceType;
  if (type && !["xhr", "fetch", "other"].includes(type)) return undefined;
  const answersData = isJsonLike(exchange) || exchange.status === 204 || exchange.method !== "GET";
  if (!answersData && !isSearchRequest(exchange, url)) return undefined;
  return AUTH_PATHS.test(url.pathname) ? "auth" : "api";
}

export function filterExchanges(exchanges: Exchange[], options: FilterOptions = {}): FilterResult {
  const kept: Classified[] = [];
  const reasons = new Map<string, NoiseReport>();
  const matchers = urlMatchers(options);
  const drop = (url: URL, reason: string) => {
    const key = `${url.origin}${url.pathname}|${reason}`;
    const report = reasons.get(key) ?? { url: url.origin + url.pathname, reason, count: 0 };
    report.count++;
    reasons.set(key, report);
  };
  for (const exchange of exchanges) {
    let url: URL;
    try {
      url = new URL(exchange.url);
    } catch {
      continue;
    }
    if (!/^(https?|wss?):$/.test(url.protocol)) continue;
    const reason = dropReason(exchange, url, options, matchers);
    if (reason) {
      drop(url, reason);
      continue;
    }
    const category = categorize(exchange, url);
    if (category) kept.push({ exchange, category });
    else drop(url, "not an API response");
  }
  return { kept, noise: [...reasons.values()].sort((a, b) => b.count - a.count) };
}

/**
 * Learns noise that the fixed lists miss: an endpoint hit at least three times, always with a
 * body, that never answers with data (event batches, client logs). Returns URL patterns.
 */
export function learnNoise(kept: Classified[]): { pattern: string; url: string }[] {
  const byEndpoint = new Map<string, Exchange[]>();
  for (const { exchange, category } of kept) {
    if (category !== "api" || exchange.method === "GET") continue;
    const url = new URL(exchange.url);
    const key = url.origin + url.pathname;
    byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), exchange]);
  }
  const learned: { pattern: string; url: string }[] = [];
  for (const [key, list] of byEndpoint) {
    if (list.length < 3) continue;
    const empty = list.every(
      (item) => (item.responseBody ?? "").trim().length <= 2 || item.status === 204,
    );
    const eventLike = list.every((item) =>
      /"(events?|event_type|eventName|ts|timestamp|sid|session_id|batch)"/.test(
        item.requestBody ?? "",
      ),
    );
    if (empty && eventLike) learned.push({ pattern: "^" + escapeRegex(key) + "(\\?|$)", url: key });
  }
  return learned;
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function filterOptions(overrides: Overrides, learned: string[] = []): FilterOptions {
  return {
    include: overrides.include ?? [],
    exclude: overrides.exclude ?? [],
    origins: overrides.origins ?? [],
    noise: [...(overrides.noise ?? []), ...learned],
  };
}
