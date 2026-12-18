// Explicit browser selection: account-bearing surfaces (the auth proxy, mapped reads)
// must never silently fall back to some other connected Chrome. A requested browser must
// match exactly one connected profile (by name, id, or id prefix — the same matching the
// daemon's `graft browsers` uses); no request with zero or several connected browsers is
// an error, never a guess. The resolved identity (the stable client instance id) is what
// cache keys and sessions are scoped by, so a reconnected/recreated account under the same
// name can never inherit another account's cached replies or session.

export interface ConnectedBrowser {
  clientInstanceId: string;
  name?: string | undefined;
}

export interface ResolvedBrowser {
  /** Stable account scope: the browser's client instance id. */
  identity: string;
  clientInstanceId: string;
  name?: string | undefined;
}

export class ExplicitBrowserError extends Error {}

export interface BrowserDispatch {
  browser?: string;
  browserId?: string;
}

/** One CLI execution keeps its first resolved browser through every browser-backed step. */
export class ExecutionBrowser {
  private bound: ResolvedBrowser | undefined;

  async resolve(input: {
    selector: string | undefined;
    requested: string | undefined;
    remote: boolean;
    browsers: () => Promise<{ browsers?: unknown; error?: unknown }>;
  }): Promise<BrowserDispatch> {
    if (![input.selector, input.requested, input.remote, this.bound].some(Boolean)) return {};
    const result = await input.browsers();
    if (result.error) throw new ExplicitBrowserError(String(result.error));
    const connected = Array.isArray(result.browsers) ? (result.browsers as ConnectedBrowser[]) : [];
    const candidate = resolveExplicitBrowser({
      requested: input.selector ?? input.requested,
      connected,
      context: "this command",
    });
    this.bound ??= candidate;
    const live = assertBrowserStillConnected(this.bound, connected, "this command");
    if (
      candidate.identity !== live.identity ||
      (input.requested &&
        resolveExplicitBrowser({ requested: input.requested, connected }).identity !==
          live.identity)
    )
      throw new ExplicitBrowserError("BROWSER_UNAVAILABLE: the command's target browser changed.");
    return { browser: input.selector ?? live.clientInstanceId, browserId: live.clientInstanceId };
  }
}

function browserMatches(
  browsers: readonly ConnectedBrowser[],
  selector: string,
): ConnectedBrowser[] {
  const exact = browsers.filter((browser) => browser.clientInstanceId === selector);
  if (exact.length) return exact;
  const names = browsers.filter((browser) => browser.name === selector);
  return names.length
    ? names
    : browsers.filter((browser) => browser.clientInstanceId.startsWith(selector));
}

/** The stable identity of a connected browser. */
export function browserIdentityOf(browser: ConnectedBrowser): string {
  return browser.clientInstanceId;
}

function label(browser: ConnectedBrowser): string {
  return browser.name
    ? `${browser.name} (${browser.clientInstanceId.slice(0, 8)})`
    : browser.clientInstanceId.slice(0, 8);
}

/**
 * Resolves the browser an operation must run in, or throws ExplicitBrowserError:
 * - requested: exactly one connected match (name/id/prefix), else unknown or ambiguous.
 * - not requested: the single connected browser when `requireExplicit` is false; with
 *   `requireExplicit` (account-bearing surfaces) an explicit --browser is always required.
 * - zero connected: disconnected, always an error.
 */
export function resolveExplicitBrowser(input: {
  requested?: string | undefined;
  connected: readonly ConnectedBrowser[];
  requireExplicit?: boolean;
  context?: string;
}): ResolvedBrowser {
  const context = input.context ?? "this operation";
  const connected = input.connected;
  const requested = input.requested?.trim() || undefined;
  if (!requested) {
    if (input.requireExplicit)
      throw new ExplicitBrowserError(
        `${context} needs an explicit browser: pass --browser <name> (see graft browsers). ` +
          `There is no fallback to another connected Chrome.`,
      );
    if (connected.length === 0)
      throw new ExplicitBrowserError(
        `No browser is connected for ${context}. Open Chrome with Graft loaded, then retry.`,
      );
    if (connected.length > 1)
      throw new ExplicitBrowserError(
        `Several browsers are connected (${connected.map(label).join(", ")}). ` +
          `Pick one with --browser <name> (see graft browsers); ${context} will not guess.`,
      );
    const only = connected[0] as ConnectedBrowser;
    return {
      identity: browserIdentityOf(only),
      clientInstanceId: only.clientInstanceId,
      name: only.name,
    };
  }
  const matches = browserMatches(connected, requested);
  if (matches.length === 0)
    throw new ExplicitBrowserError(
      `No connected browser matches --browser ${requested} for ${context} ` +
        `(connected: ${connected.length ? connected.map(label).join(", ") : "none"}). ` +
        `It is disconnected or unknown; refusing to fall back to another Chrome. ` +
        `See graft browsers.`,
    );
  if (matches.length > 1)
    throw new ExplicitBrowserError(
      `--browser ${requested} is ambiguous for ${context}: it matches ${matches.map(label).join(", ")}. ` +
        `Name one browser exactly (see graft browsers).`,
    );
  const found = matches[0] as ConnectedBrowser;
  return {
    identity: browserIdentityOf(found),
    clientInstanceId: found.clientInstanceId,
    name: found.name,
  };
}

/**
 * Re-checks a previously resolved browser against the currently connected ones, by its stable
 * client instance id. A browser that disconnected (or was replaced by a new instance under the
 * same name) between an authorization step and execution fails here instead of silently
 * running in another Chrome. Returns the still-connected browser's fresh resolution.
 */
export function assertBrowserStillConnected(
  resolved: ResolvedBrowser,
  connected: readonly ConnectedBrowser[],
  context = "this operation",
): ResolvedBrowser {
  const found = connected.find((browser) => browser.clientInstanceId === resolved.clientInstanceId);
  if (!found)
    throw new ExplicitBrowserError(
      `Browser ${label({ clientInstanceId: resolved.clientInstanceId, name: resolved.name })} ` +
        `for ${context} is disconnected or changed ` +
        `(connected: ${connected.length ? connected.map(label).join(", ") : "none"}). ` +
        `Refusing to run in another Chrome; reconnect that profile, then retry. See graft browsers.`,
    );
  return {
    identity: browserIdentityOf(found),
    clientInstanceId: found.clientInstanceId,
    name: found.name ?? resolved.name,
  };
}
