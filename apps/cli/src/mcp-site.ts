import {
  listAbilities,
  loadModel,
  siteName,
  siteScopedTools,
  type CatalogTool,
} from "@browserkit/tools/site-to-api";

// `graft mcp --site <domain>` (also the positional `graft mcp <domain>`): one mapped site as its
// own focused MCP server. Its tools are derived deterministically from that site's mapped
// operations and saved abilities; no browser_code, no catalog_search and no other site's tools
// are listed or callable. Calls go through the same catalog path as the full surface (blocked
// sites, receipts, structured output, irreversible confirmation and tasks).
export interface SiteScope {
  site: string;
  tools: CatalogTool[];
}

/** Loads one site's focused tool list, failing cleanly when the site has nothing to serve. */
export async function loadSiteScope(input: string): Promise<SiteScope> {
  const site = siteName(input);
  if (!site) throw new Error("--site needs a mapped site domain, for example example.com");
  const model = await loadModel(site);
  if (!model) throw new Error(`${site} is not mapped yet. Map it first: graft map ${site}`);
  const abilities = await listAbilities(site).catch(() => []);
  const tools = siteScopedTools(site, model, abilities);
  if (!tools.length)
    throw new Error(
      `${site} has no operations or abilities to serve. Map it first: graft map ${site}`,
    );
  return { site, tools };
}
