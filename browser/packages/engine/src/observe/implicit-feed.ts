// Opt-in guard for route-triggered implicit feed loads: a settings-like route or an open dialog
// can cause a single-page app to fetch its default home timeline behind the UI the agent asked
// for. The guard surfaces that load (and remembers destinations that did it) instead of leaving
// the background feed to look like page content. Off unless the user turns it on.

export interface FeedRequestFact {
  url: string;
  method?: string;
  type?: string;
  requestBody?: string;
  startedAt?: number;
}

export interface ImplicitFeedInspectInput {
  enabled: boolean;
  routeUrl: string;
  dialogOpen: boolean;
  explicitFeedNavigation?: boolean;
  requests: readonly FeedRequestFact[];
}

export type ImplicitFeedReason =
  "route-triggered-feed" | "dialog-background-feed" | "known-destination";

export interface ImplicitFeedLoad {
  url: string;
  method?: string;
  evidence: string;
  reason: ImplicitFeedReason;
  destination: string;
  knownDestination?: boolean;
}

export const IMPLICIT_FEED_GUARD_KEY = "graft-implicit-feed-guard";

const SETTINGS_ROUTE =
  /\/(?:settings?|account|accounts|preferences?|privacy|security|admin|manage|management|config|configuration|options)(?:\/|$|[?#])/i;
const FEED_ROUTE = /(?:^|\/)(?:feed|feeds|timeline|for[-_]?you|following|home)(?:\/|$|[?#])/i;
const FEED_WORD =
  /(?:^|[\/_.\-?&=])(?:timeline|feed|feeds|for[-_]?you|following|home[-_]?timeline|latest[-_]?timeline|user[-_]?tweets)(?:$|[\/_.\-?&=])/i;
const FEED_OPERATION =
  /\b(?:HomeTimeline|HomeLatestTimeline|Timeline|Feed|ForYou|FollowingTimeline|UserTweets)\b/;
const STATIC_TYPES = new Set(["Image", "Font", "Stylesheet", "Script", "Media"]);

function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? url;
  }
}

function destinationOf(routeUrl: string): string {
  try {
    const parsed = new URL(routeUrl);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "") || "/"}`;
  } catch {
    return routeUrl;
  }
}

/** A settings/account-like route or an open dialog: the flow was not a feed navigation. */
export function protectedFeedRoute(routeUrl: string, dialogOpen: boolean): boolean {
  if (dialogOpen) return true;
  try {
    return SETTINGS_ROUTE.test(new URL(routeUrl).pathname);
  } catch {
    return SETTINGS_ROUTE.test(routeUrl);
  }
}

export function feedRoute(routeUrl: string): boolean {
  try {
    const path = new URL(routeUrl).pathname;
    return FEED_ROUTE.test(path) && !SETTINGS_ROUTE.test(path);
  } catch {
    return FEED_ROUTE.test(routeUrl);
  }
}

function operationOf(request: FeedRequestFact): string | undefined {
  try {
    const parsed = new URL(request.url);
    const fromQuery = parsed.searchParams.get("operationName");
    if (fromQuery && FEED_OPERATION.test(fromQuery)) return fromQuery;
    const last = parsed.pathname.split("/").filter(Boolean).at(-1);
    if (last && FEED_OPERATION.test(last)) return last;
  } catch {
    // Fall through to the body.
  }
  const body = request.requestBody ?? "";
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    const visit = (value: unknown, depth: number): string | undefined => {
      if (depth > 4 || !value || typeof value !== "object") return undefined;
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = visit(item, depth + 1);
          if (found) return found;
        }
        return undefined;
      }
      const record = value as Record<string, unknown>;
      const name = record.operationName;
      if (typeof name === "string" && FEED_OPERATION.test(name)) return name;
      for (const item of Object.values(record)) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return undefined;
    };
    return visit(parsed, 0);
  } catch {
    const match = FEED_OPERATION.exec(body);
    return match?.[0];
  }
}

function feedRequest(request: FeedRequestFact): { evidence: string } | undefined {
  if (request.type && STATIC_TYPES.has(request.type)) return undefined;
  const url = request.url;
  if (!/^https?:\/\//i.test(url)) return undefined;
  let path = url;
  try {
    const parsed = new URL(url);
    path = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep the raw URL for a loose match.
  }
  const operation = operationOf(request);
  if (!operation && !FEED_WORD.test(path)) return undefined;
  const method = (request.method ?? "GET").toUpperCase();
  const safe = safeUrl(url);
  const evidence = operation
    ? `${method} ${safe} (GraphQL ${operation})`
    : `${method} ${safe} (feed-like request)`;
  return { evidence };
}

/**
 * Remembers which protected destinations caused an implicit feed load. A later visit to the same
 * destination is flagged even before the feed request appears, so the guard names the destination
 * rather than relying on URL matching alone.
 */
export class ImplicitFeedGuard {
  private readonly known = new Map<string, Set<string>>();

  inspect(input: ImplicitFeedInspectInput): ImplicitFeedLoad[] {
    if (!input.enabled || !input.routeUrl) return [];
    if (input.explicitFeedNavigation || feedRoute(input.routeUrl)) return [];
    if (!protectedFeedRoute(input.routeUrl, input.dialogOpen)) return [];
    const destination = destinationOf(input.routeUrl);
    const knownBefore = this.known.has(destination);
    const found: ImplicitFeedLoad[] = [];
    for (const request of input.requests) {
      const hit = feedRequest(request);
      if (!hit) continue;
      const url = safeUrl(request.url);
      const method = (request.method ?? "GET").toUpperCase();
      const feeds = this.known.get(destination) ?? new Set<string>();
      feeds.add(url);
      this.known.set(destination, feeds);
      found.push({
        url,
        method,
        evidence: `${hit.evidence} on ${input.dialogOpen ? "an open dialog" : "a settings-like route"}`,
        reason: input.dialogOpen ? "dialog-background-feed" : "route-triggered-feed",
        destination,
        ...(knownBefore ? { knownDestination: true } : {}),
      });
      if (found.length >= 10) break;
    }
    if (found.length) return found;
    const remembered = this.known.get(destination);
    if (!remembered?.size) return [];
    return [...remembered].slice(0, 10).map((url) => ({
      url,
      evidence: "destination previously loaded a feed implicitly; flagging before it happens",
      reason: "known-destination" as const,
      destination,
      knownDestination: true,
    }));
  }

  reset(): void {
    this.known.clear();
  }
}

const tabGuards = new Map<number, ImplicitFeedGuard>();

export function implicitFeedGuardForTab(tabId: number): ImplicitFeedGuard {
  let guard = tabGuards.get(tabId);
  if (!guard) {
    guard = new ImplicitFeedGuard();
    tabGuards.set(tabId, guard);
  }
  return guard;
}

export function resetImplicitFeedGuards(): void {
  tabGuards.clear();
}

export function implicitFeedGuardNote(loads: readonly ImplicitFeedLoad[]): string {
  const first = loads[0];
  if (!first) return "";
  const what =
    first.reason === "known-destination"
      ? "destination known to load a feed implicitly"
      : "route-triggered feed load";
  const method = first.method ? `${first.method} ` : "";
  return `implicit-feed guard: ${what} ${method}${first.url} at ${first.destination} (${first.evidence}); no feed navigation was issued, so do not treat that background feed as requested content`;
}
