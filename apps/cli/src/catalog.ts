import {
  catalogToolsForSite,
  listAbilities,
  listSites,
  loadModel,
  runAbility,
  searchCatalog,
  structuredOutput,
  type CatalogTool,
} from "@browserkit/tools/site-to-api";
import { siteMapper } from "@browserkit/tools/site-to-api/runtime";
import { assertSiteAllowed } from "@browserkit/tools/web-gate";
import { randomUUID } from "node:crypto";
import {
  buildExecutionReceipt,
  executionReceiptStatus,
  writeOutcomeOf,
  writeOutcomeReceiptStatus,
  type ExecutionReceiptStatus,
} from "@graft/protocol";
import { stripIntent, withIntent } from "./mcp-feedback.js";

export type { CatalogTool };

/** Mapped operations and saved abilities, one stable tool name each. */
export async function loadCatalog(): Promise<CatalogTool[]> {
  const sites = await listSites().catch(() => []);
  const taken = new Set<string>();
  const tools: CatalogTool[] = [];
  for (const entry of sites) {
    const [model, abilities] = await Promise.all([
      loadModel(entry.site).catch(() => undefined),
      listAbilities(entry.site).catch(() => []),
    ]);
    tools.push(...catalogToolsForSite(entry.site, model, abilities, taken));
  }
  return tools;
}

export function catalogFingerprint(
  tools: readonly {
    name: string;
    description: string;
    inputSchema?: unknown;
    annotations?: unknown;
  }[],
): string {
  // Schema and annotations count too: a re-saved ability with new inputs is a changed tool.
  return tools
    .map((tool) =>
      [
        tool.name,
        tool.description,
        JSON.stringify(tool.inputSchema ?? null),
        JSON.stringify(tool.annotations ?? null),
      ].join("\n"),
    )
    .join("\n");
}

export function catalogMcpTool(tool: CatalogTool): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
  };
}

/** Runs a catalog tool and answers with its MCP result (text, plus structuredContent). */
export async function callCatalogResult(
  name: string,
  args: Record<string, unknown>,
  tools: readonly CatalogTool[],
): Promise<Record<string, unknown>> {
  return catalogCallResult(name, await callCatalog(name, args, tools), tools);
}

/** A catalog call's MCP result: the JSON as text, plus `structuredContent` when declared. */
function catalogReceiptStatus(value: unknown): ExecutionReceiptStatus {
  const object =
    value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  const writeOutcome = object
    ? (writeOutcomeOf(object) ?? writeOutcomeOf(object.structuredContent))
    : undefined;
  return writeOutcome
    ? writeOutcomeReceiptStatus(writeOutcome)
    : executionReceiptStatus({ ok: true });
}

export function catalogCallResult(
  name: string,
  value: unknown,
  tools: readonly CatalogTool[],
): Record<string, unknown> {
  const tool = tools.find((candidate) => candidate.name === name);
  const schema = tool?.outputSchema;
  const structured = schema ? structuredOutput(value, schema) : undefined;
  const effect = typeof tool?.effect === "string" ? tool.effect : "read";
  const receipt = buildExecutionReceipt({
    executionId: randomUUID(),
    operation: effect === "read" ? "mapped.read" : "mapped.call",
    surface: "mcp",
    guarantee: effect === "read" ? "structured_outcome" : "checked_receipt",
    status: catalogReceiptStatus(value),
    ok: true,
  });
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
    ...(structured ? { structuredContent: structured } : {}),
    executionReceipt: receipt,
    isError: false,
  };
}

/** `catalog_search`, or `site__…` runs that operation or ability. */
export async function callCatalog(
  name: string,
  args: Record<string, unknown>,
  cached?: readonly CatalogTool[],
): Promise<unknown> {
  const tools = cached && cached.length ? cached : await loadCatalog();
  // A caller's `intent` is dropped before any operation or ability sees the arguments.
  const { args: clean } = stripIntent(args);
  if (name === "catalog_search") {
    const query = typeof clean.query === "string" ? clean.query.trim() : "";
    if (!query) throw new Error("query is required");
    return searchCatalog([...tools], query).map((tool) => ({
      name: tool.name,
      description: tool.description,
      effect: tool.effect,
      inputSchema: withIntent(tool.inputSchema),
    }));
  }
  const tool =
    tools.find((item) => item.name === name) ??
    (await loadCatalog()).find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  // Standing policy before any way runs: a site the user blocked stays blocked on this
  // path too (confirmed task calls included). The card only ever adds a question.
  await assertSiteAllowed(tool.site);
  if (tool.kind === "ability") {
    const run = await runAbility(tool.site, tool.id, clean);
    return { result: run.result, via: run.via };
  }
  // A saved output shape is the reserved `shape` argument on mapped operations; unknown names
  // fail closed inside siteMapper.call before any request is sent.
  let callArgs = clean;
  let shape: string | undefined;
  if (typeof clean.shape === "string" && clean.shape.trim()) {
    const { shape: shapeName, ...rest } = clean;
    callArgs = rest;
    shape = shapeName.trim();
  }
  return (await siteMapper(tool.site)).call(tool.id, callArgs, shape ? { shape } : undefined);
}

/** Finds mapped operations and abilities by text; each match is also its own listed tool. */
export const CATALOG_SEARCH_TOOL = {
  name: "catalog_search",
  description:
    "Find mapped site operations and saved abilities by text. Each match is a tool this server also lists.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};
