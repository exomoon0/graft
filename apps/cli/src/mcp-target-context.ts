import { AsyncLocalStorage } from "node:async_hooks";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import { randomUUID } from "node:crypto";
import type { CoreConnectionOptions, GraftClient } from "./client.js";
import { resolveRemoteProfile, type ResolvedRemoteTarget } from "./remotes.js";
import type { McpExtensions } from "./mcp-extensions.js";
import type { McpSurface } from "./mcp-registry.js";
import type { SiteScope } from "./mcp-site.js";
import { assertSiteAllowed } from "@browserkit/tools/web-gate";
import { catalogCallResult, type CatalogTool } from "./catalog.js";
import {
  assertBrowserStillConnected,
  resolveExplicitBrowser,
  type BrowserDispatch,
  type ConnectedBrowser,
  type ResolvedBrowser,
} from "./browser-selection.js";
import { resolveTrustedPrincipal } from "@graft/location";
import { assertReadOperation, callMappedOperation } from "./mapped-call.js";
import { mappedReadCall, mappedReadToolName, type MappedReadDeps } from "./mcp-mapped.js";

type Json = Record<string, unknown>;

export interface ServerState {
  readonly dataDir: string | undefined;
  readonly scope: SiteScope | undefined;
  readonly connection: Readonly<CoreConnectionOptions>;
  readonly selector: string | undefined;
  readonly target: ResolvedRemoteTarget | undefined;
  readonly surface: McpSurface;
  readonly graft: () => Promise<GraftClient>;
  readonly bindBrowser: () => Promise<ResolvedBrowser>;
  extensions?: McpExtensions;
}

export const serverContext = new AsyncLocalStorage<ServerState>();
export function serverState(): ServerState {
  const state = serverContext.getStore();
  if (!state) throw new Error("MCP server execution context is missing");
  return state;
}

export function browserTapAllowed(state: ServerState): boolean {
  return !state.scope && state.surface !== "mapped";
}

export async function pinnedBrowser(requested: string | undefined): Promise<BrowserDispatch> {
  const server = serverState();
  if (!server.selector && !server.target && server.surface !== "mapped")
    return requested ? { browser: requested } : {};
  if (server.target && requested) resolveRemoteProfile(server.target, requested);
  const bound = await server.bindBrowser();
  const available = await listConnectedBrowsers();
  assertBrowserStillConnected(bound, available, "this MCP server");
  if (
    requested &&
    resolveExplicitBrowser({ requested, connected: available }).identity !== bound.identity
  )
    throw new Error("BROWSER_UNAVAILABLE: the requested browser differs from the pinned target");
  return boundDispatch(bound);
}

function boundDispatch(bound: ResolvedBrowser): BrowserDispatch {
  return {
    browser: serverState().selector ?? bound.clientInstanceId,
    browserId: bound.clientInstanceId,
  };
}

export async function listConnectedBrowsers(): Promise<ConnectedBrowser[]> {
  const client = await serverState().graft();
  const reply = await client.browsers();
  if (reply.error) throw new Error(String(reply.error));
  return (reply.browsers as ConnectedBrowser[] | undefined) ?? [];
}

/** How the restricted mapped-read surface runs a granted operation (reads re-verified). */
export function mappedDeps(): MappedReadDeps {
  return {
    dataDir: serverState().dataDir,
    trustedPrincipal: () => resolveTrustedPrincipal(serverState().dataDir),
    // Explicit browser, operator-configured only (GRAFT_BROWSER): mapped calls re-resolve it
    // per call and refuse a disconnected/unknown/ambiguous browser instead of falling back.
    // The gate's resolved identity flows into the mapped call, scoping its session to that
    // one profile and re-verifying it again before execution.
    browser: serverState().selector,
    connectedBrowsers: listConnectedBrowsers,
    boundBrowser: async () =>
      assertBrowserStillConnected(await serverState().bindBrowser(), await listConnectedBrowsers()),
    runOperation: (site, operation, params, browser) =>
      serverState().selector || serverState().target || serverState().surface === "mapped"
        ? runPinnedMappedRead(site, operation, params, browser)
        : callMappedOperation(site, operation, params, {
            ...(browser ? { resolvedBrowser: browser } : {}),
            connectedBrowsers: listConnectedBrowsers,
          }),
    effectOf: async (site, operation) => {
      await assertReadOperation(site, operation);
      return "read";
    },
  };
}

async function runPinnedMappedRead(
  site: string,
  operation: string,
  params: Json,
  resolved?: ResolvedBrowser,
  shape?: string,
): Promise<unknown> {
  const expected = await serverState().bindBrowser();
  const browser = resolved?.clientInstanceId;
  if (browser !== expected.clientInstanceId)
    throw new Error("BROWSER_UNAVAILABLE: the grant target changed");
  if (!browser) throw new Error("BROWSER_UNAVAILABLE: a resolved browser is required");
  const client = await serverState().graft();
  const body = { site, operation, params, shape, readOnly: true };
  const result = await client.browserRun({
    session: `mcp-read-${randomUUID()}`,
    ...boundDispatch(expected),
    ...(adBlockOptedOutByEnv(adBlockEnvValue()) ? { adBlock: false } : {}),
    code: `return await siteMapper.call(${JSON.stringify(body)});`,
  });
  if (result.error) throw new Error(String(result.error));
  return result.value;
}

export async function callPinnedRead(
  tool: CatalogTool,
  args: Json,
  tools: readonly CatalogTool[],
): Promise<unknown> {
  await assertSiteAllowed(tool.site);
  const { shape, ...params } = args;
  if (shape !== undefined && (typeof shape !== "string" || !shape.trim()))
    throw new Error("shape must be a non-empty saved output shape name");
  let value: unknown;
  const permitted = await mappedReadCall(
    mappedReadToolName(tool.site, tool.id),
    params,
    {
      ...mappedDeps(),
      runOperation: async (site, operation, params, browser) => {
        value = await runPinnedMappedRead(site, operation, params, browser, shape?.trim());
        return value;
      },
    },
    { site: tool.site, operation: tool.id },
  );
  if (permitted && typeof permitted === "object" && "isError" in permitted && permitted.isError)
    return permitted;
  return catalogCallResult(tool.name, value, tools);
}
