import { liveMappedReadGrants, resolveTrustedPrincipal } from "@graft/location";
import { callCatalogResult, catalogCallResult, type CatalogTool } from "./catalog.js";
import { runToolSafely, text } from "./mcp-reply.js";
import { callPinnedRead, type ServerState } from "./mcp-target-context.js";

// ONE server-side authorization predicate for catalog tools, applied identically to listed,
// direct and queued (task-augmented) calls on every MCP surface and transport: local stdio and
// HTTP serve the owner's catalog; pinned endpoints (remote host, fixed browser, mapped surface)
// dispatch only live granted mapped reads for the trusted principal; a site-scoped server serves
// only that site's tools. Denials are the same PERMISSION_NEEDED answer everywhere.

type Json = Record<string, unknown>;

/** A server is pinned when it targets a remote, a fixed browser, or the mapped-read surface. */
export function catalogPinned(
  state: Pick<ServerState, "selector" | "target" | "surface">,
): boolean {
  return Boolean(state.selector || state.target || state.surface === "mapped");
}

export interface CatalogAuthorization {
  granted: boolean;
  reason?: string;
}

export async function authorizeCatalogTool(
  state: ServerState,
  tool: CatalogTool | undefined,
): Promise<CatalogAuthorization> {
  if (!tool) return { granted: false, reason: "Unknown tool" };
  if (state.scope && !state.scope.tools.some((item) => item.name === tool.name))
    return {
      granted: false,
      reason: `Unknown tool ${tool.name}: this server serves only ${state.scope.site}'s mapped operations and abilities.`,
    };
  if (!catalogPinned(state)) return { granted: true };
  if (tool.kind !== "operation" || tool.effect !== "read")
    return {
      granted: false,
      reason: "PERMISSION_NEEDED: a pinned catalog only dispatches granted mapped reads",
    };
  let principal: string;
  try {
    principal = await resolveTrustedPrincipal(state.dataDir);
  } catch (error) {
    return {
      granted: false,
      reason: `PERMISSION_NEEDED: trusted principal could not be resolved (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
  const grants = await liveMappedReadGrants(principal, state.dataDir);
  const matched = grants.filter(
    (grant) => grant.user === principal && grant.site === tool.site && grant.operation === tool.id,
  );
  if (matched.length !== 1)
    return {
      granted: false,
      reason:
        `PERMISSION_NEEDED: ${tool.id} on ${tool.site} for principal "${principal}" is not granted. ` +
        `Grant it with: graft permissions grant mapped --site ${tool.site} --op ${tool.id} --user ${principal}`,
    };
  return { granted: true };
}

/** The same predicate decides which catalog tools are listed on this server. */
export async function listableCatalogTools(
  state: ServerState,
  tools: readonly CatalogTool[],
): Promise<CatalogTool[]> {
  if (!catalogPinned(state)) return [...tools];
  const listed: CatalogTool[] = [];
  for (const tool of tools)
    if ((await authorizeCatalogTool(state, tool)).granted) listed.push(tool);
  return listed;
}

function refuse(reason: string): Promise<unknown> {
  return runToolSafely(async () => {
    throw new Error(reason);
  }, text);
}

/** Dispatches one catalog tool through the shared predicate (direct, queued and code-mode). */
export async function dispatchCatalogTool(
  state: ServerState,
  name: string,
  args: Json,
  tools: readonly CatalogTool[],
): Promise<unknown> {
  const tool = tools.find((candidate) => candidate.name === name);
  // `catalog_search` is the catalog's own read-only index tool; unknown names on a local
  // (owner) server keep callCatalog's clear Unknown tool error.
  if (!tool) {
    if (name === "catalog_search") {
      if (!catalogPinned(state))
        return runToolSafely(() => callCatalogResult(name, args, tools), text);
      const listed = await listableCatalogTools(state, tools);
      return runToolSafely(
        async () =>
          listed.length
            ? callCatalogResult(name, args, listed)
            : catalogCallResult(name, [], tools),
        text,
      );
    }
    if (!catalogPinned(state))
      return runToolSafely(() => callCatalogResult(name, args, tools), text);
    return refuse(`Unknown tool ${name}: a pinned catalog only dispatches granted mapped reads`);
  }
  const authorization = await authorizeCatalogTool(state, tool);
  if (!authorization.granted)
    return refuse(authorization.reason ?? `PERMISSION_NEEDED: ${name} is not authorized`);
  if (!catalogPinned(state)) return runToolSafely(() => callCatalogResult(name, args, tools), text);
  return runToolSafely(async () => callPinnedRead(tool, args, tools), text);
}
