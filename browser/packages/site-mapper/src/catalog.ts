import { createHash } from "node:crypto";
import type { Ability } from "./abilities.js";
import { abilityEffect, effectAnnotations, operationEffect, type CallEffect } from "./effect.js";
import { operationInputSchema } from "./mcp.js";
import { offeredOperations } from "./op-hygiene.js";
import { describeOperation } from "./op-catalog.js";
import { operationOutputSchema } from "./output-schema.js";
import type { Operation, SiteModel } from "./types.js";

type Json = Record<string, unknown>;

/** One mapped operation or saved ability, named for the unified MCP catalog. */
export interface CatalogTool {
  name: string;
  site: string;
  kind: "operation" | "ability";
  id: string;
  effect: CallEffect;
  description: string;
  inputSchema: Json;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  /** MCP `outputSchema` (object root), when the operation's answer shape is known. */
  outputSchema?: Json;
}

const SHAPE_ARGUMENT = {
  type: "string",
  description:
    "Optional saved output shape name for this operation (a compact projection saved with graft sites shape set); unknown names fail closed.",
} as const;

/** Adds the optional `shape` projection argument unless the operation already declares one. */
function shapeInputSchema(operation: Operation, schema: Json): Json {
  const properties = schema.properties;
  if (
    properties &&
    typeof properties === "object" &&
    !Array.isArray(properties) &&
    "shape" in (properties as Json)
  )
    return schema;
  return {
    ...schema,
    properties: {
      ...((properties && typeof properties === "object" && !Array.isArray(properties)
        ? properties
        : {}) as Json),
      shape: SHAPE_ARGUMENT,
    },
  };
}

/** `amazon.in` + `searchProducts` → `site__amazon_in__searchProducts`. */
export function catalogToolsForSite(
  site: string,
  model: SiteModel | undefined,
  abilities: readonly Ability[],
  taken: Set<string>,
): CatalogTool[] {
  const tools: CatalogTool[] = [];
  for (const operation of offeredOperations(model?.operations ?? [])) {
    const effect = operationEffect(operation);
    tools.push({
      name: claimName(site, operation.id, taken, "operation"),
      site,
      kind: "operation",
      id: operation.id,
      effect,
      description: `${describeOperation(operation)} (${effect}).`,
      inputSchema: shapeInputSchema(
        operation,
        operationInputSchema(operation, model ?? { operations: [operation] }),
      ),
      annotations: effectAnnotations(effect),
      ...withSchema(operationOutputSchema(operation)),
    });
  }
  for (const ability of abilities) {
    const effect = abilityEffect(ability);
    tools.push({
      name: claimName(site, ability.name, taken, "ability"),
      site,
      kind: "ability",
      id: ability.name,
      effect,
      description: `${ability.description ?? ability.name}: a saved ability on ${site} (${effect}). Returns {result, via}.`,
      inputSchema: {
        type: "object",
        ...((ability.inputs ?? {}) as Json),
      },
      annotations: effectAnnotations(effect),
    });
  }
  return tools;
}

/**
 * A single site's catalog tools with short, deterministic tool names (the site is the server):
 * operations keep their sanitized id; an ability with the same name gets `_ability` and any
 * remaining collision gets `_2`, `_3`, ... . Descriptions, input/output schemas, effects and
 * annotations are the catalog's own, unchanged.
 */
export function siteScopedTools(
  site: string,
  model: SiteModel | undefined,
  abilities: readonly Ability[],
): CatalogTool[] {
  const namespaced = catalogToolsForSite(site, model, abilities, new Set());
  const used = new Set<string>();
  return namespaced.map((tool) => {
    let base = tool.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 55) || "tool";
    if (tool.kind === "ability" && used.has(base)) base = `${base.slice(0, 47)}_ability`;
    let name = base;
    let n = 2;
    while (used.has(name)) {
      const suffix = `_${n}`;
      n += 1;
      name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    }
    used.add(name);
    return { ...tool, name };
  });
}

/** Every term must appear in the name, site, id or description; reads first. */
export function searchCatalog(
  tools: readonly CatalogTool[],
  query: string,
  limit = 20,
): CatalogTool[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const wantsWrite = WRITE_WORDS.test(query);
  return tools
    .map((tool) => {
      const hay = `${tool.name} ${tool.site} ${tool.id} ${tool.description}`.toLowerCase();
      const score = terms.reduce((count, term) => count + (hay.includes(term) ? 1 : 0), 0);
      return { tool, score };
    })
    .filter((item) => item.score === terms.length)
    .sort(
      (a, b) =>
        b.score - a.score ||
        effectRank(a.tool.effect, wantsWrite) - effectRank(b.tool.effect, wantsWrite) ||
        a.tool.name.localeCompare(b.tool.name),
    )
    .slice(0, limit)
    .map((item) => item.tool);
}

/** A search for a site, a page or a read must not offer a write first: Sentry's envelope did. */
const WRITE_WORDS =
  /\b(?:write|create|post|send|submit|delete|remove|update|edit|upload|buy|order|pay|purchase|comment|reply|like|follow|save|set|publish|invite|add)\b/i;

const EFFECT_ORDER: Record<CallEffect, number> = { read: 0, write: 1, irreversible: 2 };

function effectRank(effect: CallEffect, wantsWrite: boolean): number {
  return wantsWrite ? 0 : EFFECT_ORDER[effect];
}

function claimName(
  site: string,
  id: string,
  taken: Set<string>,
  kind: "operation" | "ability",
): string {
  let base = `site__${slug(site)}__${slug(id)}`;
  if (kind === "ability" && taken.has(base)) base = `${base}_ability`;
  base = fit(base, site, id);
  let name = base;
  let n = 2;
  while (taken.has(name)) {
    const suffix = `_${n}`;
    n += 1;
    name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  taken.add(name);
  return name;
}

function slug(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "item";
}

function fit(name: string, site: string, id: string): string {
  if (name.length <= 64) return name;
  const hash = createHash("sha256").update(`${site}\0${id}`).digest("hex").slice(0, 8);
  return `${name.slice(0, 64 - hash.length - 1)}_${hash}`;
}

function withSchema(schema: Json | undefined): { outputSchema?: Json } {
  return schema ? { outputSchema: schema } : {};
}
