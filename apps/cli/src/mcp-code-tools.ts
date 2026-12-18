import {
  loadModel,
  operationDeclaration,
  generateStandaloneClient,
  searchCatalog,
} from "@browserkit/tools/site-to-api";
import type { GraftClient } from "./client.js";
import { callCatalogResult, type CatalogTool } from "./catalog.js";
import type { TaskContext } from "./mcp-tasks.js";
import { errorResult } from "./mcp-code-mode.js";
import { sendFeedbackCall, stripIntent } from "./mcp-feedback.js";
import { graftRequestsCall } from "./mcp-requests.js";

// The handlers behind the code-surface tools: browser_code and catalog_search by default, plus
// the local send_feedback report, and the older five with --tools five.

type Json = Record<string, unknown>;
export interface CodeToolDeps {
  graft: () => Promise<GraftClient>;
  catalog: () => readonly CatalogTool[];
  /** Resolves once the first catalog load has finished (or a bounded wait ran out). */
  catalogReady?: () => Promise<void>;
  session: string;
  callChat: (name: string, args: Json, signal?: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
  context?: TaskContext;
  /** The caller's intent, already stripped from the arguments by the dispatch above us. */
  intent?: string;
}

function text(value: unknown): Json {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
    isError: false,
  };
}

export async function codeSurfaceCall(
  name: string,
  args: Json,
  deps: CodeToolDeps,
): Promise<unknown> {
  // `intent` is stripped here too (the MCP dispatch already did), so it can never ride into a
  // cell, a site call or a chat; send_feedback is the one handler that may record it.
  const { args: clean, intent: own } = stripIntent(args);
  const intent = own ?? deps.intent;
  try {
    if (name === "browser_code") return await browserCode(clean, deps);
    if (name === "send_feedback") return await sendFeedbackCall(clean, intent);
    if (name === "catalog_search") return await catalogSearch(clean, deps);
    if (name === "graft_requests") return text(await graftRequestsCall(clean, deps.graft));
    if (name === "graft_find") return text(await find(clean, deps));
    if (name === "graft_call") return await call(clean, deps);
    return errorResult(new Error(`Unknown tool ${name}`));
  } catch (error) {
    return errorResult(error);
  }
}

function browserCode(args: Json, deps: CodeToolDeps): Promise<unknown> {
  // One cell, run to completion in the daemon: a cell that hands off to the user (a passkey, a
  // fingerprint, a code) waits in Chrome until they finish, then continues. There is no parked
  // handle to resume any more — the call itself blocks, bounded by the cell timeout.
  if (typeof args.code !== "string" || !args.code.trim()) {
    if (typeof args.resume === "string" && args.resume.trim())
      return Promise.reject(
        new Error(
          "browser_code no longer parks cells: there is no resume handle. Run the code again.",
        ),
      );
    return Promise.reject(new Error("browser_code needs {code}"));
  }
  return deps.callChat("browser_code", args, deps.signal);
}

/** `<site>/<id>` or the catalog's own `site__…` name. */
function findTool(tools: readonly CatalogTool[], ref: string): CatalogTool | undefined {
  return tools.find((tool) => tool.name === ref || `${tool.site}/${tool.id}` === ref);
}

async function find(args: Json, deps: CodeToolDeps): Promise<unknown> {
  await deps.catalogReady?.();
  const tools = deps.catalog();
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (ref.startsWith("site:")) {
    const model = await loadModel(ref.slice(5));
    if (!model) throw new Error(`${ref.slice(5)} is not mapped. Learn it: graft compile <url>`);
    return generateStandaloneClient(model).declarations;
  }
  if (ref) {
    const tool = findTool(tools, ref);
    if (!tool) throw new Error(`Unknown ref ${ref}; search with graft_find {query}`);
    const model = tool.kind === "operation" ? await loadModel(tool.site) : undefined;
    const signature = model ? operationDeclaration(model, tool.id) : undefined;
    return {
      ref: `${tool.site}/${tool.id}`,
      effect: tool.effect,
      dts:
        signature ??
        `declare function ${tool.id}(params: ${JSON.stringify(tool.inputSchema)}): Promise<unknown>;`,
      example: { tool: "graft_call", arguments: { ref: `${tool.site}/${tool.id}`, params: {} } },
    };
  }
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) throw new Error("Pass {query} or {ref}");
  return searchCatalog([...tools], query)
    .slice(0, 8)
    .map((tool) => `${tool.site}/${tool.id} · ${tool.effect} · ${tool.description.split("\n")[0]}`);
}

async function catalogSearch(args: Json, deps: CodeToolDeps): Promise<unknown> {
  await deps.catalogReady?.();
  // The same result as the full surface's catalog_search branch.
  return callCatalogResult("catalog_search", args, deps.catalog());
}

async function call(args: Json, deps: CodeToolDeps): Promise<unknown> {
  await deps.catalogReady?.();
  const ref = String(args.ref ?? "");
  const tool = findTool(deps.catalog(), ref);
  const params = (args.params as Json | undefined) ?? {};
  // The same result as the site tool itself, structuredContent included.
  return callCatalogResult(tool?.name ?? ref, params, deps.catalog());
}
