// The mapped read-only operations behind `graft stream --op` and `graft sql sync`: the site's
// model says which operations exist and what each does, and only reads are ever called here.
// Loaded lazily (the site-to-api module costs most of a second); the daemon host must already
// be installed (cli-main does that) so calls reach the user's Chrome through the daemon bridge.
//
// Browser identity: an explicit --browser (or an already-resolved browser from the MCP
// mapped-read gate) flows end to end — it scopes the site client's exported session and page
// session, and is re-verified after the client is built and before every execution. When a
// browser selector is given but its identity cannot be established (no connected-browser
// list, unknown, ambiguous, or disconnected), the call refuses instead of running in some
// other connected Chrome.

import type { Bridge } from "@browserkit/tools/site-to-api";
import {
  assertBrowserStillConnected,
  resolveExplicitBrowser,
  type ConnectedBrowser,
  type ResolvedBrowser,
} from "./browser-selection.js";

export type { ConnectedBrowser, ResolvedBrowser } from "./browser-selection.js";

export interface MappedCallOptions {
  /** Explicit --browser selector (profile name, client id or id prefix). */
  browser?: string | undefined;
  /** An already-resolved browser identity (e.g. from the mapped-read gate). */
  resolvedBrowser?: ResolvedBrowser | undefined;
  /** Lists the currently connected browsers, for establishing/re-verifying the identity. */
  connectedBrowsers?: (() => Promise<readonly ConnectedBrowser[]>) | undefined;
  /** Explicit browser bridge (the SDK's own daemon connection); default: the shared bridge. */
  bridge?: (() => Promise<Bridge>) | undefined;
  context?: string | undefined;
  /** Saved output shape name (same projection as `graft call --shape` and MCP mapped tools). */
  shape?: string | undefined;
}

/**
 * Establishes the browser identity for one mapped call, or undefined when the caller named no
 * browser (legacy single-browser behaviour). A named browser with no way to list the connected
 * ones cannot be established, so it refuses rather than guessing a profile.
 */
export async function resolveMappedBrowser(
  options: MappedCallOptions = {},
): Promise<ResolvedBrowser | undefined> {
  const context = options.context ?? "the mapped call";
  if (options.resolvedBrowser) {
    if (options.connectedBrowsers)
      return assertBrowserStillConnected(
        options.resolvedBrowser,
        await options.connectedBrowsers(),
        context,
      );
    return options.resolvedBrowser;
  }
  if (!options.browser) return undefined;
  if (!options.connectedBrowsers)
    throw new Error(
      `--browser ${options.browser} was given for ${context}, but the connected browsers cannot ` +
        `be listed, so its identity cannot be established; refusing to run in an unscoped ` +
        `profile. See graft browsers.`,
    );
  return resolveExplicitBrowser({
    requested: options.browser,
    connected: await options.connectedBrowsers(),
    requireExplicit: true,
    context,
  });
}

export interface MappedOperation {
  id: string;
  method?: string;
  path?: string;
  role?: string;
  kind?: string;
  effect?: unknown;
  summary?: string;
}

type SiteApiModule = typeof import("@browserkit/tools/site-to-api");
type SiteApi = Awaited<ReturnType<SiteApiModule["siteMapper"]>>;

let apiModule: Promise<typeof import("@browserkit/tools/site-to-api")> | undefined;

function loadApi(): Promise<typeof import("@browserkit/tools/site-to-api")> {
  apiModule ??= import("@browserkit/tools/site-to-api");
  return apiModule;
}

/** The host part of a site argument: a URL becomes its hostname, a bare host stays as written. */
export function siteHost(site: string): string {
  const trimmed = site.trim();
  try {
    return new URL(trimmed).hostname || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? trimmed;
  }
}

/** Every operation of a mapped site, or an honest error when the site was never mapped. */
export async function listMappedOperations(site: string): Promise<MappedOperation[]> {
  const { loadCurrentModel } = await loadApi();
  const model = await loadCurrentModel(siteHost(site));
  if (!model)
    throw new Error(
      `${siteHost(site)} is not mapped yet. Map it first: graft map ${siteHost(site)}`,
    );
  return model.operations;
}

/** The operations of a site that only read: the only ones stream/sync may call. */
export async function listReadOperations(site: string): Promise<string[]> {
  const { operationEffect } = await loadApi();
  const operations = await listMappedOperations(site);
  return operations.filter((op) => operationEffect(op) === "read").map((op) => op.id);
}

/** Refuses an operation that is unknown or not a read, before anything is called. */
export async function assertReadOperation(site: string, operation: string): Promise<void> {
  const { operationEffect } = await loadApi();
  const operations = await listMappedOperations(site);
  const found = operations.find((op) => op.id === operation);
  if (!found)
    throw new Error(
      `${siteHost(site)} has no operation ${operation}. See its operations: graft sites`,
    );
  if (operationEffect(found) !== "read")
    throw new Error(
      `${operation} on ${siteHost(site)} is not a read operation; graft stream and graft sql sync only call reads`,
    );
}

/** Calls one mapped operation the way `graft call` does (page endpoint or API call, no model). */
export async function callMappedOperation(
  site: string,
  operation: string,
  params: Record<string, unknown> = {},
  options: MappedCallOptions = {},
): Promise<unknown> {
  const resolved = await resolveMappedBrowser(options);
  const { siteMapper } = await loadApi();
  const shared = options.bridge ? { bridge: options.bridge } : {};
  const api: SiteApi = await siteMapper(
    siteHost(site),
    resolved
      ? {
          ...shared,
          browser: resolved.clientInstanceId,
          browserIdentity: resolved.identity,
          transport: "page",
          session: false,
          refreshSession: false,
          ...(options.connectedBrowsers
            ? {
                verifyBrowser: async () => {
                  await resolveMappedBrowser({
                    resolvedBrowser: resolved,
                    connectedBrowsers: options.connectedBrowsers,
                    context: options.context,
                  });
                },
              }
            : {}),
        }
      : shared,
  );
  // The client is built (its scoped session loaded); re-verify the identity before executing,
  // so a disconnect between authorization and execution refuses instead of running elsewhere.
  await resolveMappedBrowser({ ...options, resolvedBrowser: resolved });
  const shape = options.shape?.trim() || undefined;
  if (api.pageEndpoint(operation)) {
    const value = await api.fetchPage(operation, params as Record<string, string>);
    if (!shape) return value;
    const { applyNamedShape } = await loadApi();
    return applyNamedShape(siteHost(site), operation, shape, value);
  }
  return api.call(operation, params, shape ? { shape } : undefined);
}
