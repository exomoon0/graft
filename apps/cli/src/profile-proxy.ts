// Per-profile proxy routing for managed Chrome profiles: either one fixed proxy server
// (--proxy-server=<scheme://host:port>) or a PAC URL (--proxy-pac-url=<url>), never both.
// The chosen routing is stored on the profile's state entry in profiles.json, so a later
// launch that omits the flags reuses it, and passing a flag for a stopped profile replaces
// the stored routing (clearing the other kind). Profiles launched without either flag keep
// no proxy routing at all.

/** A proxy-routing usage error: marked so the CLI exits 2 (see exit-codes.ts). */
export class ProfileUsageError extends Error {
  readonly usage = true;
}

/** The proxy routing a profile carries or a launch requests (mutually exclusive kinds). */
export interface ProxyRouting {
  proxyServer?: string | undefined;
  proxyPacUrl?: string | undefined;
}

const PROXY_SERVER_SCHEMES = ["http:", "https:", "socks4:", "socks5:"];

/** Extracts the explicit port from a proxy address, or undefined when none is written. */
function explicitPort(text: string): string | undefined {
  const authority = text.slice(text.indexOf("://") + 3).split(/[/?#]/, 1)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPort.startsWith("[")) {
    const rest = hostPort.slice(hostPort.indexOf("]") + 1);
    return rest.startsWith(":") ? rest.slice(1) : undefined;
  }
  const colon = hostPort.lastIndexOf(":");
  return colon === -1 ? undefined : hostPort.slice(colon + 1);
}

/** Parses a flag value as a URL, or fails as a usage error naming the expected shape. */
function parseFlagUrl(issue: string, text: string, expected: string): URL {
  try {
    return new URL(text);
  } catch {
    throw new ProfileUsageError(`${issue}: ${text}. Expected ${expected}.`);
  }
}

/** Fails when a parsed flag URL wants a host it does not have. */
function requireHost(flag: string, text: string, expected: string, parsed: URL): void {
  if (!parsed.hostname)
    throw new ProfileUsageError(`${flag} needs a host: ${text}. Expected ${expected}.`);
}

/** Stored routing must never carry credentials, so none may enter profiles.json. */
function rejectCredentials(flag: string, text: string, expected: string, parsed: URL): void {
  if (parsed.username || parsed.password)
    throw new ProfileUsageError(
      `${flag} must not carry credentials: ${text}. Expected ${expected}.`,
    );
}

/** A proxy server address is bare: no path beyond "/", no query, no fragment. */
function requireBareAddress(text: string, expected: string, parsed: URL): void {
  const barePath = parsed.pathname === "" || parsed.pathname === "/";
  if (!barePath || parsed.search || parsed.hash)
    throw new ProfileUsageError(
      `--proxy-server must be just a proxy address, with no path, query or fragment: ${text}. Expected ${expected}.`,
    );
}

/** The explicit port of a proxy address must be written and within 1-65535. */
function requireExplicitPort(text: string, expected: string): void {
  const port = explicitPort(text);
  if (port === undefined || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65_535)
    throw new ProfileUsageError(
      `--proxy-server needs a valid explicit port (1-65535): ${text}. Expected ${expected}.`,
    );
}

/**
 * Validates a --proxy-server value: <scheme://host:port> with scheme http, https, socks4 or
 * socks5 and an explicit port. Returns the trimmed value as given (Chrome gets it verbatim).
 */
export function validateProxyServer(value: string): string {
  const text = value.trim();
  const expected =
    "--proxy-server <scheme://host:port> (scheme http, https, socks4 or socks5, with a port)";
  if (!text) throw new ProfileUsageError(`--proxy-server needs a value: ${expected}.`);
  const parsed = parseFlagUrl("--proxy-server is not a valid proxy address", text, expected);
  if (!PROXY_SERVER_SCHEMES.includes(parsed.protocol))
    throw new ProfileUsageError(
      `--proxy-server scheme must be http, https, socks4 or socks5: ${text}. Expected ${expected}.`,
    );
  requireHost("--proxy-server", text, expected, parsed);
  requireExplicitPort(text, expected);
  rejectCredentials("--proxy-server", text, expected, parsed);
  requireBareAddress(text, expected, parsed);
  return text;
}

/** Validates a --proxy-pac-url value: an http(s) URL. Returns the trimmed value as given. */
export function validateProxyPacUrl(value: string): string {
  const text = value.trim();
  const expected = "--proxy-pac-url <http(s) URL>";
  if (!text) throw new ProfileUsageError(`--proxy-pac-url needs a value: ${expected}.`);
  const parsed = parseFlagUrl("--proxy-pac-url is not a valid URL", text, expected);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new ProfileUsageError(
      `--proxy-pac-url must be http or https: ${text}. Expected ${expected}.`,
    );
  requireHost("--proxy-pac-url", text, expected, parsed);
  rejectCredentials("--proxy-pac-url", text, expected, parsed);
  return text;
}

/**
 * The routing a launch explicitly requests, or undefined when neither flag was given.
 * Supplying both kinds is a usage error; supplying one validates it.
 */
export function requestedProxyRouting(options: ProxyRouting): ProxyRouting | undefined {
  const hasServer = options.proxyServer !== undefined;
  const hasPac = options.proxyPacUrl !== undefined;
  if (hasServer && hasPac)
    throw new ProfileUsageError(
      "--proxy-server and --proxy-pac-url cannot be used together; pass only one proxy routing flag.",
    );
  if (hasServer) return { proxyServer: validateProxyServer(options.proxyServer as string) };
  if (hasPac) return { proxyPacUrl: validateProxyPacUrl(options.proxyPacUrl as string) };
  return undefined;
}

/**
 * The routing stored on a profile entry, validated. A stored entry carrying both kinds (or
 * an invalid value) fails closed instead of launching Chrome with ambiguous routing.
 */
export function persistedProxyRouting(entry: ProxyRouting): ProxyRouting {
  if (entry.proxyServer !== undefined && entry.proxyPacUrl !== undefined)
    throw new ProfileUsageError(
      "This profile's stored proxy routing is invalid: both a proxy server and a PAC URL are stored. " +
        "Relaunch it stopped with --proxy-server or --proxy-pac-url to replace the stored routing.",
    );
  if (entry.proxyServer !== undefined)
    return { proxyServer: validateProxyServer(entry.proxyServer) };
  if (entry.proxyPacUrl !== undefined)
    return { proxyPacUrl: validateProxyPacUrl(entry.proxyPacUrl) };
  return {};
}

/** True when two routings are the same kind with the same value (absent kinds match). */
export function sameProxyRouting(a: ProxyRouting, b: ProxyRouting): boolean {
  return (
    (a.proxyServer || undefined) === (b.proxyServer || undefined) &&
    (a.proxyPacUrl || undefined) === (b.proxyPacUrl || undefined)
  );
}

/**
 * Reuse guard for a running profile: routing can only change via a restart, so an explicit
 * request that differs from the running profile's stored routing fails with the stop command.
 * No request (flags omitted) always matches: the running profile keeps its stored routing.
 */
export function assertProxyRoutingMatches(
  name: string,
  requested: ProxyRouting | undefined,
  current: ProxyRouting,
): void {
  if (requested && !sameProxyRouting(requested, current))
    throw new Error(
      `Profile ${name} is already running with different proxy routing; ` +
        `stop it first: graft browsers stop ${name}`,
    );
}

/** A copy of the entry carrying exactly `routing` (the other kind is cleared). */
export function withProxyRouting<T extends ProxyRouting>(entry: T, routing: ProxyRouting): T {
  const next: ProxyRouting = { ...entry };
  delete next.proxyServer;
  delete next.proxyPacUrl;
  if (routing.proxyServer) next.proxyServer = routing.proxyServer;
  if (routing.proxyPacUrl) next.proxyPacUrl = routing.proxyPacUrl;
  return next as T;
}
