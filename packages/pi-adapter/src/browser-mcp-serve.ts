import { assertNoSealedSecrets } from "@graft/protocol";
import type { McpBridge } from "./mcp-bridge-types.js";

// One mcp.* call from a browser_code cell: discovery (list/allTools/search) or a tool call
// with the run's signal. Extracted from browser-code-tool so that file stays under its limit.

const MCP_NOT_DISCOVERY = Symbol("mcp-not-discovery");

/**
 * list/allTools/search requests, or MCP_NOT_DISCOVERY when the request is a tool call.
 * Synchronous on purpose: the bridge call must be entered in the same tick the cell starts,
 * so a cancel landing right after execute() still finds the call's abort listener armed.
 */
function serveMcpDiscovery(
  request: Record<string, unknown>,
  mcp: McpBridge,
  signal: AbortSignal | undefined,
): Promise<unknown> | typeof MCP_NOT_DISCOVERY {
  if (request.list === true) return mcp.list(signal);
  if (request.allTools === true) {
    if (!mcp.all)
      throw new Error("mcp.allTools is unavailable here; use mcp.list() or mcp.search(query).");
    return mcp.all(signal);
  }
  if (typeof request.search !== "string") return MCP_NOT_DISCOVERY;
  if (!mcp.search) throw new Error("mcp.search is unavailable here; use mcp.list().");
  const limit = typeof request.limit === "number" ? request.limit : undefined;
  return mcp.search(request.search, limit === undefined ? {} : { limit }, signal);
}

/** One mcp.* call from a cell: list, or call one tool with JSON args and the run's signal. */
export async function serveMcp(
  request: Record<string, unknown>,
  mcp: McpBridge | undefined,
  signal: AbortSignal | undefined,
  steps: Record<string, unknown>[],
): Promise<unknown> {
  if (!mcp)
    throw new Error("No MCP tools are connected to this chat; there is nothing for mcp.* to call.");
  const discovery = serveMcpDiscovery(request, mcp, signal);
  if (discovery !== MCP_NOT_DISCOVERY) return discovery;
  const server = String(request.server ?? "");
  const tool = String(request.tool ?? "");
  const args =
    request.args && typeof request.args === "object" && !Array.isArray(request.args)
      ? (request.args as Record<string, unknown>)
      : {};
  // Egress canary: a cookie or token never leaves for an outside MCP server.
  assertNoSealedSecrets(args, `mcp.call ${server}.${tool}`);
  const value = await mcp.call(server, tool, args, signal);
  steps.push({ action: "mcp", result: value, server, tool });
  return value;
}
