import { CODE_SURFACE_TOOLS, LEGACY_SURFACE_TOOLS } from "./mcp-code-mode.js";
import { MEMORY_TOOLS } from "./mcp-memory.js";

// The one registry of MCP surfaces and their tools. CLI help and docs are generated from here so
// the default surface (browser_code + catalog_search), legacy (alias five), browser data /
// history (alias memory), full (all) and mapped surfaces cannot drift from what is served.

export type McpSurface = "code" | "legacy" | "full" | "data" | "mapped";

export interface McpSurfaceTool {
  name: string;
  description: string;
}

export interface McpSurfaceSpec {
  name: McpSurface;
  aliases: readonly string[];
  description: string;
  tools?: readonly McpSurfaceTool[];
}

export const MCP_SURFACES: readonly McpSurfaceSpec[] = [
  {
    name: "code",
    aliases: [],
    description: "default: browser_code + catalog_search",
    tools: CODE_SURFACE_TOOLS,
  },
  {
    name: "legacy",
    aliases: ["five"],
    description: "older three-tool surface: browser_code, graft_find, graft_call (alias: five)",
    tools: LEGACY_SURFACE_TOOLS,
  },
  {
    name: "full",
    aliases: ["all"],
    description:
      "every browser tool (including browser_identity and browser_handoff), every mapped operation and saved ability, plus graft_status, graft_routine, browser_action, send_feedback, graft_remote_readiness, graft_remote_carryover and graft_timeline (alias: all)",
  },
  {
    name: "data",
    aliases: ["memory"],
    description:
      "browser data / history: read-only tabs, history, bookmarks, downloads, top sites and saved sites (alias: memory)",
    tools: MEMORY_TOOLS,
  },
  {
    name: "mapped",
    aliases: ["mapped-read"],
    description:
      "restricted mapped-read surface: only granted mapped read operations (alias: mapped-read)",
  },
];

/** Canonical surface for a --tools/--surface value, or undefined when it is not a surface. */
export function resolveMcpSurface(value: string): McpSurface | undefined {
  const wanted = value.trim().toLowerCase();
  for (const surface of MCP_SURFACES)
    if (surface.name === wanted || surface.aliases.includes(wanted)) return surface.name;
  return undefined;
}

export function mcpSurfaceNames(): string[] {
  return MCP_SURFACES.map((surface) => surface.name);
}

export function mcpSurfaceValues(): string[] {
  return MCP_SURFACES.flatMap((surface) => [surface.name, ...surface.aliases]);
}

function firstLine(text: string): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/** The MCP tool-list documentation, generated from the registry above. */
export function mcpToolDocs(): string {
  const lines: string[] = [
    "Surfaces (--tools <name> or --surface <name>; aliases in parentheses):",
  ];
  for (const surface of MCP_SURFACES) {
    const alias = surface.aliases.length ? ` (${surface.aliases.join(", ")})` : "";
    lines.push(`  ${surface.name}${alias}: ${surface.description}`);
    for (const tool of surface.tools ?? [])
      lines.push(`    ${tool.name} — ${firstLine(tool.description)}`);
  }
  return lines.join("\n");
}
