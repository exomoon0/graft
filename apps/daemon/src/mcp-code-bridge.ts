import {
  assertNoSealedSecrets,
  writeOutcomeLine,
  writeOutcomeOf,
  type WriteOutcome,
} from "@graft/protocol";

/** The connected MCP tools, exposed inside browser_code as mcp.<server>.<tool>(args). */
export interface McpBridge {
  /** Per-server counts and a token-budgeted set of one-line tool refs, with a hint to search. */
  list(signal?: AbortSignal): Promise<unknown>;
  /** Every tool ref (`ALL_TOOLS`), schema-free. */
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
import type { McpClientManager } from "./mcp-client-manager.js";
import { mcpCallTimeoutError, requestDeadline } from "./mcp-client-utilities.js";
import {
  allToolsList,
  indexServers,
  listing,
  searchTools,
  type IndexedServer,
  type ListedMcpServer,
  type ToolRef,
} from "./mcp-tool-index.js";

/** One MCP call inside a cell never waits longer than this, even if the run budget is longer. */
export const MCP_CALL_TIMEOUT_MS = 30_000;
/** Discovery inside a cell is bounded too, so a hung server cannot stall a whole listing. */
export const MCP_DISCOVERY_TIMEOUT_MS = 45_000;
const MCP_DISCOVERY_TIMEOUT_CODE = "MCP_DISCOVERY_TIMEOUT";

export interface McpCodeBridgeOptions {
  callTimeoutMs?: number;
  discoveryTimeoutMs?: number;
}

type CallResult = {
  isError?: unknown;
  content?: { type?: unknown; text?: unknown }[];
  structuredContent?: unknown;
};

/**
 * The daemon's side of `mcp.<server>.<tool>(args)` inside browser_code. The manager owns the
 * real connections (and their 30 s discovery cache); this bridge owns the slug names, the capped
 * list, search, JSON in/out, error text, per-call timeout and cancellation. No Graft (browser) tool
 * is ever in the list, so mcp cannot recurse. `<server>` is the slug from the server's display
 * name (`notion`) or, as before, its capability id (`cap_...`).
 */
export class McpCodeBridge implements McpBridge {
  private servers: IndexedServer[] | undefined;
  /** slug.tool and serverId.tool -> the manager's (serverId, toolName). */
  private targets = new Map<string, { server: string; tool: string }>();
  private readonly callTimeoutMs: number;
  private readonly discoveryTimeoutMs: number;

  constructor(
    private readonly manager: Pick<McpClientManager, "listMcpTools" | "callMcpTool">,
    options: McpCodeBridgeOptions = {},
  ) {
    this.callTimeoutMs = options.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? MCP_DISCOVERY_TIMEOUT_MS;
  }

  async list(signal?: AbortSignal): Promise<unknown> {
    return listing(await this.refresh(signal));
  }

  /** `ALL_TOOLS`: every connected tool ref, schema-free, with its token estimate. */
  async all(signal?: AbortSignal): Promise<unknown> {
    return allToolsList(await this.refresh(signal));
  }

  async search(
    query: string,
    options: { limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ToolRef[]> {
    const servers = this.servers ?? (await this.refresh(signal));
    return searchTools(servers, String(query ?? ""), options.limit);
  }

  async call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // Discovery is lazy: a script may call a tool without listing first. The manager's cache keeps
    // repeat listings cheap, and a server connected after the first listing is found by a fresh one.
    if (!this.servers) await this.refresh(signal);
    const name = `${server}.${tool}`;
    let target = this.targets.get(name);
    if (!target) {
      await this.refresh(signal);
      target = this.targets.get(name);
    }
    if (!target) throw new Error(this.unknownTool(name));
    const deadline = requestDeadline(signal, this.callTimeoutMs);
    let result: CallResult;
    try {
      result = (await this.manager.callMcpTool(
        target.server,
        target.tool,
        args,
        deadline.signal,
      )) as CallResult;
    } catch (error) {
      if (!signal?.aborted && deadline.timedOut()) throw mcpCallTimeoutError(this.callTimeoutMs);
      throw error;
    } finally {
      deadline.dispose();
    }
    if (result?.isError === true) throw toolError(result);
    return toolValue(result);
  }

  private async refresh(signal?: AbortSignal): Promise<IndexedServer[]> {
    const deadline = requestDeadline(signal, this.discoveryTimeoutMs);
    let reply: { servers?: ListedMcpServer[] };
    try {
      reply = (await this.manager.listMcpTools(undefined, deadline.signal)) as {
        servers?: ListedMcpServer[];
      };
    } catch (error) {
      if (!signal?.aborted && deadline.timedOut())
        throw new Error(
          `${MCP_DISCOVERY_TIMEOUT_CODE}: MCP tool discovery did not finish within ${this.discoveryTimeoutMs} ms.`,
          { cause: error },
        );
      throw error;
    } finally {
      deadline.dispose();
    }
    const servers = indexServers(reply.servers ?? []);
    this.targets = new Map();
    for (const entry of servers)
      for (const ref of entry.tools) {
        const target = { server: entry.serverId, tool: ref.name };
        this.targets.set(`${entry.serverId}.${ref.name}`, target);
        this.targets.set(`${entry.slug}.${ref.name}`, target);
      }
    this.servers = servers;
    return servers;
  }

  private unknownTool(name: string): string {
    const all = (this.servers ?? []).flatMap((entry) => entry.tools);
    if (!all.length) return `no MCP tool named ${name}. No MCP tools are connected.`;
    const tool = name.slice(name.indexOf(".") + 1);
    const near = searchTools(this.servers ?? [], `${name} ${tool}`, 5);
    const shown = (near.length ? near : all.slice(0, 5)).map((ref) => `${ref.slug}.${ref.name}`);
    return `no MCP tool named ${name}. Closest: ${shown.join(", ")}. Use mcp.search(query) to find others.`;
  }
}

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

/** One mcp.* call from a cell: list, or call one tool with JSON args and the call's signal. */
export async function serveMcpCall(
  request: Record<string, unknown>,
  mcp: McpBridge | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!mcp)
    throw new Error(
      "No MCP tools are connected to this session; there is nothing for mcp.* to call.",
    );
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
  return mcp.call(server, tool, args, signal);
}

/** A failed call's error keeps its write outcome, so a cell never retries a write blind. */
export function toolError(result: CallResult): Error & { writeOutcome?: WriteOutcome } {
  const outcome = writeOutcomeOf(result.structuredContent);
  const text = toolText(result);
  if (!outcome) return new Error(text);
  return Object.assign(new Error(`${text}\n${writeOutcomeLine(outcome)}`), {
    writeOutcome: outcome,
  });
}

function toolText(result: CallResult): string {
  const parts = (result.content ?? [])
    .filter((part) => part && (part.type === "text" || part.text !== undefined))
    .map((part) => String(part.text ?? ""));
  const text = parts.join("\n").trim();
  if (text) return text;
  return result.structuredContent === undefined
    ? "The MCP tool reported an error without a message."
    : JSON.stringify(result.structuredContent).slice(0, 2000);
}

function toolValue(result: CallResult): unknown {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const texts = (result?.content ?? [])
    .filter((part) => part && part.text !== undefined)
    .map((part) => String(part.text ?? ""));
  const whole = parseJson(texts.join("\n"));
  if (whole.ok) return whole.value;
  // A JSON block plus a warning block stays JSON: the warning goes in its own field.
  const parsed = texts.map(parseJson);
  const data = parsed.flatMap((item) =>
    item.ok && typeof item.value === "object" && item.value ? [item.value] : [],
  );
  const [only] = data;
  if (data.length !== 1 || !only) return texts.join("\n");
  const warnings = texts
    .filter((_, index) => parsed[index]?.ok !== true)
    .map((text) => text.trim());
  return withWarnings(only, warnings.filter(Boolean));
}

function parseJson(text: string): { ok: boolean; value?: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function withWarnings(value: object, warnings: string[]): unknown {
  if (!warnings.length) return value;
  if (Array.isArray(value)) return Object.assign(value, { warnings });
  return "warnings" in value ? { ...value, toolWarnings: warnings } : { ...value, warnings };
}
