import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  AUTH_PROXY_HOST,
  DEFAULT_AUTH_PROXY_PORT,
  makeTokenAuthorizer,
  parseAllowlist,
  proxyCell,
  startAuthProxy,
  type ProxySender,
  type ProxyUpstreamResponse,
} from "./auth-proxy.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DaemonHost } from "./host.js";
import { dataDirectory } from "./client.js";
import {
  resolveExplicitBrowser,
  type ConnectedBrowser,
  type ResolvedBrowser,
} from "./browser-selection.js";
import { FileHttpCache } from "./http-cache.js";
import { readTokens, verifyToken } from "./mcp-tokens.js";

// `graft auth-proxy --allow <domain,...> --browser <name>`: forwards local HTTP requests into the connected
// Chrome (the locks live in auth-proxy.ts). Off unless started with an explicit allowlist;
// clients authenticate with a `graft mcp token create` token (Bearer), reads only unless
// --allow-write is given.

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

export const AUTH_PROXY_HELP = `Usage: graft auth-proxy --allow <domain[,domain...]> --browser <name> [--port ${DEFAULT_AUTH_PROXY_PORT}] [--allow-write] [--cache [--cache-ttl <seconds>] [--cache-file <path>]]

Serves a proxy on http://${AUTH_PROXY_HOST}:${DEFAULT_AUTH_PROXY_PORT} that makes each request
through your signed-in Chrome (its cookies and TLS stack; no password or cookie is ever read out).
--browser <name> is required and explicit: requests run only in that connected Chrome profile,
and a disconnected, unknown or ambiguous browser refuses the request — the proxy never falls
back to another connected Chrome (different accounts on one site stay separate).
Point scripts and generated SDKs at it with the full target URL as the path:

  curl -H "Authorization: Bearer $GRAFT_TOKEN" \\
    http://${AUTH_PROXY_HOST}:${DEFAULT_AUTH_PROXY_PORT}/https://example.com/api/items

--allow is required, comma-separated hostnames. example.com matches only that host;
*.example.com matches any subdomain of it (not the apex itself). There is no "*" allowlist.
Every request needs Authorization: Bearer <token> from graft mcp token create (or the
GRAFT_AUTH_PROXY_TOKEN environment secret); without a valid token the answer is 401.
GET and HEAD only, unless --allow-write also allows POST, PUT, PATCH and DELETE (403 otherwise).
The proxy binds 127.0.0.1 only, sends no CORS headers, and strips Set-Cookie from responses, so
session cookies never leave Chrome. Generated Python clients (graft compile --lang py) speak
exactly this protocol and read GRAFT_AUTH_PROXY_URL and GRAFT_TOKEN from the environment.
--cache opts into an ordinary local response cache for GETs (default off): fresh replies are
served from ~/.local/share/graft/http-cache.json within their TTL (Cache-Control max-age, or
--cache-ttl seconds, default 60), stale ETag replies revalidate with a 304, and a successful
write clears that origin's cached reads. Only 200s without Set-Cookie are stored; replies
carry x-graft-cache: hit|miss|revalidated. Cached replies are scoped to the resolved browser
identity (an account change starts cold), and requests with caller cookies or an unresolved
browser bypass the cache entirely.`;

function portOf(args: Args): number {
  const raw = flag(args, "port");
  if (raw === undefined) return DEFAULT_AUTH_PROXY_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid --port: ${raw}`);
  return port;
}

/**
 * Resolves the explicit --browser against the currently connected Chromes, per request.
 * Throws (fail closed) when it is disconnected, unknown or ambiguous, so the proxy answers
 * 502 and nothing reaches another account's Chrome.
 */
export function makeAuthProxyBrowserResolver(
  host: Pick<DaemonHost, "browsers" | "browser">,
): () => Promise<ResolvedBrowser> {
  return async () => {
    const reply = await host.browsers();
    if (reply.error) throw new Error(String(reply.error));
    const connected = (reply.browsers as ConnectedBrowser[] | undefined) ?? [];
    return resolveExplicitBrowser({
      requested: host.browser,
      connected,
      requireExplicit: true,
      context: "graft auth-proxy",
    });
  };
}

/** The sender session for one browser identity: accounts never share a proxy session. */
export function authProxySessionFor(identity: string): string {
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  return `auth-proxy-${hash}`;
}

function browserSender(host: DaemonHost): ProxySender {
  return async (request) => {
    if (!request.browserIdentity || !request.browserClientInstanceId)
      throw new Error(
        "auth-proxy needs a resolved explicit browser (--browser <name>); refusing to run " +
          "the request in an unscoped session",
      );
    const reply = (await host.runInBrowser(proxyCell(request), {
      session: authProxySessionFor(request.browserIdentity),
      timeoutMs: 35_000,
      browser: request.browserClientInstanceId,
    })) as ProxyUpstreamResponse | undefined;
    if (!reply || typeof reply.status !== "number")
      throw new Error("Chrome returned no response for the proxied request");
    return reply;
  };
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

function cacheTtlMs(args: Args): number {
  if (args.flags["cache-ttl"] === true)
    throw new Error("Usage: graft auth-proxy --cache-ttl <seconds>");
  const raw = flag(args, "cache-ttl");
  if (raw === undefined) return 60_000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400)
    throw new Error(`--cache-ttl must be seconds up to 86400 (got "${raw}")`);
  return Math.round(seconds * 1000);
}

async function runAuthProxy(host: DaemonHost, args: Args): Promise<number> {
  const allow = parseAllowlist(flag(args, "allow"));
  if (!host.browser)
    throw new Error(
      "graft auth-proxy needs an explicit browser: --browser <name> (a connected Chrome " +
        "profile from graft browsers). It never falls back to another connected Chrome.",
    );
  const allowWrite = has(args, "allow-write");
  const cache = has(args, "cache")
    ? new FileHttpCache({
        filePath: flag(args, "cache-file") ?? join(dataDirectory(), "http-cache.json"),
        defaultTtlMs: cacheTtlMs(args),
      })
    : undefined;
  const envToken = process.env.GRAFT_AUTH_PROXY_TOKEN || undefined;
  if (!envToken && !(await readTokens()).length)
    process.stderr.write(
      "Warning: no client token exists yet, so every request will be 401. Create one with " +
        "`graft mcp token create --name <client>` (or set GRAFT_AUTH_PROXY_TOKEN).\n",
    );
  const server = await startAuthProxy({
    allow,
    allowWrite,
    port: portOf(args),
    send: browserSender(host),
    authorize: makeTokenAuthorizer((token) => verifyToken(token), envToken),
    browserIdentity: makeAuthProxyBrowserResolver(host),
    requireBrowser: true,
    ...(cache ? { cache } : {}),
  });
  out(`Auth proxy at ${server.url} (127.0.0.1 only)`);
  out(
    `Allowing ${server.allow.join(", ")} — ${server.allowWrite ? "reads and writes" : "reads only (GET/HEAD); writes need --allow-write"}.`,
  );
  out("Requests need Authorization: Bearer <token> from graft mcp token create.");
  out(`Requests run only in browser ${host.browser} (--browser); no fallback to another Chrome.`);
  if (cache)
    out(
      "GET response cache on (hit/miss/revalidated in x-graft-cache); writes clear their origin.",
    );
  try {
    await waitForSignal();
  } finally {
    await server.close();
  }
  return 0;
}

export function authProxyCommand(host: DaemonHost): Command {
  return {
    name: "auth-proxy",
    group: "Browser",
    summary: "localhost proxy that calls sites as you, through your signed-in Chrome",
    help: AUTH_PROXY_HELP,
    run: (args) => runAuthProxy(host, args),
  };
}
