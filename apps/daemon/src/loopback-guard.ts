import type { IncomingMessage } from "node:http";

// One lock for every HTTP server the daemon opens on this machine. Each server already binds to
// 127.0.0.1 and asks for its own token; this adds the checks a hostile web page could otherwise
// slip past: a Host name other than this machine (DNS rebinding), a request the browser marks as
// coming from another site, and a mutating request that is not JSON (a plain HTML form post
// needs no CORS preflight, so it must never be accepted).

const LOOPBACK_NAMES = ["127.0.0.1", "localhost", "[::1]"];
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface LoopbackRefusal {
  status: number;
  error: string;
}

/** The Host values a server on `port` answers to. */
export function loopbackHosts(port: number): Set<string> {
  return new Set(LOOPBACK_NAMES.map((name) => `${name}:${port}`));
}

/**
 * Why a request must be refused, or undefined when it may go on to the token check.
 * `allowCrossSiteNavigation` is an opt-in for read-only static pages only: a top-level GET
 * navigation (Fetch Metadata mode `navigate`, as a programmatic tab open sends) is served
 * cross-site because the URL itself is the capability. Everything else — non-GET, fetch/cors
 * modes, and any server that does not opt in (every API or state-changing route) — stays refused.
 */
export function loopbackRefusal(
  request: Pick<IncomingMessage, "headers" | "method">,
  hosts: ReadonlySet<string>,
  options: {
    allowBody?: (contentType: string) => boolean;
    allowCrossSiteNavigation?: boolean;
  } = {},
): LoopbackRefusal | undefined {
  const host = String(request.headers.host ?? "").toLowerCase();
  if (!hosts.has(host))
    return { status: 421, error: "wrong host: open it at 127.0.0.1 or localhost" };
  if (crossSiteRefused(request, options))
    return { status: 403, error: "cross-site request refused" };
  if (MUTATING.has(String(request.method ?? "").toUpperCase()) && !jsonBody(request, options))
    return { status: 415, error: "send application/json" };
  return undefined;
}

/** Whether the browser's cross-site mark refuses this request (see the opt-in above). */
function crossSiteRefused(
  request: Pick<IncomingMessage, "headers" | "method">,
  options: { allowCrossSiteNavigation?: boolean },
): boolean {
  if (request.headers["sec-fetch-site"] !== "cross-site") return false;
  // Extension pages are "cross-site" to a loopback server; their Origin is checked by the server.
  if (String(request.headers.origin ?? "").startsWith("chrome-extension://")) return false;
  if (!options.allowCrossSiteNavigation) return true;
  // A top-level document navigation only: GET + navigate mode, and — when the browser
  // sends a destination at all — a document destination (never a script/style/empty
  // subresource load dressed up as a navigation). Header-less clients keep the old
  // mode-only reading so non-browser navigations are unaffected.
  const dest = request.headers["sec-fetch-dest"];
  const navigation =
    String(request.method ?? "").toUpperCase() === "GET" &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    (dest === undefined || dest === "document");
  return !navigation;
}

function jsonBody(
  request: Pick<IncomingMessage, "headers">,
  options: { allowBody?: (contentType: string) => boolean },
): boolean {
  const type = String(request.headers["content-type"] ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (!type) return true;
  return options.allowBody ? options.allowBody(type) : type === "application/json";
}
