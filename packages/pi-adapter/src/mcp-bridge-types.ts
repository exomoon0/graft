/** The chat's connected MCP tools, exposed inside browser_code as mcp.<server>.<tool>(args). The daemon owns this. */
export interface McpBridge {
  /** Per-server counts and a token-budgeted set of one-line tool refs, with a hint to search. */
  list(signal?: AbortSignal): Promise<unknown>;
  /** Every tool ref (`ALL_TOOLS`), schema-free; absent bridges say to use list/search instead. */
  all?(signal?: AbortSignal): Promise<unknown>;
  /** The tools that best match a query, as one-line refs; `limit` defaults to 8. */
  search?(query: string, options?: { limit?: number }, signal?: AbortSignal): Promise<unknown>;
  /** Call one tool with JSON args; throws the tool's text on error. */
  call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
}
