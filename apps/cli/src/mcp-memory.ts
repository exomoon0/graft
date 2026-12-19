import { listSites } from "@browserkit/tools/site-to-api";
import {
  checkLocalReadGrant,
  resolveGrantUser,
  type LocalReadOperation,
  type UserGrantCheck,
} from "@graft/location";
import { CODE_SURFACE_TOOLS, LEGACY_SURFACE_TOOLS } from "./mcp-code-mode.js";

// `graft mcp --tools data` (alias --memory): a read-only server over the browser's data / history
// — what the user has open and where they have been. Open tabs, history, bookmarks, downloads,
// new-tab top sites and the user's mapped (saved) sites; no tool here opens, clicks, types,
// evaluates page code or changes anything. Each browser read is a fixed browser_code cell built
// from JSON-encoded arguments, so no caller text runs as code.
//
// Every read is also gated by a user-scoped local grant (@graft/location user-grants): the
// server-side caller (GRAFT_GRANT_USER/GRAFT_USER, else "local") needs a grant for the exact
// operation — `graft permissions grant history.search --user local`. No grant, the wrong user,
// or an expired/revoked grant means that source never runs: it is named in `missing` with the
// grant command (or, when nothing requested is granted, the whole call is refused). One
// operation's grant never enables another, and a grant's --max-results caps the call's limit.

type Json = Record<string, unknown>;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const SOURCES = ["tabs", "history", "bookmarks", "downloads", "topSites"];

/** An authenticated named HTTP client never inherits the server operator's memory grants. */
export function memoryGrantScope(client?: string, dataDir?: string): MemoryGrantOptions {
  return {
    ...(client ? { user: client } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
  };
}

/** Each recall source read needs its own single-operation grant. */
const SOURCE_OPERATIONS: Record<string, LocalReadOperation> = {
  tabs: "tabs.list",
  history: "history.search",
  bookmarks: "bookmarks.search",
  downloads: "downloads.list",
  topSites: "topSites.list",
};

/** Who a memory call is checked as, and where grants live; defaults are the server's own. */
export interface MemoryGrantOptions {
  user?: string | undefined;
  dataDir?: string | undefined;
  now?: (() => number) | undefined;
}

type Denied = { source: string; operation: LocalReadOperation; hint: string; line: string };

function refusalLine(check: Extract<UserGrantCheck, { ok: false }>): string {
  const expired = check.code === "GRANT_EXPIRED" ? " (the grant expired)" : "";
  return (
    `PERMISSION_NEEDED: ${check.operation} for user "${check.user}" is not granted${expired}. ` +
    `Grant it with: ${check.hint}`
  );
}

function errorResult(text: string): Json {
  return { content: [{ type: "text", text }], isError: true };
}

function priorMissing(value: Json): unknown[] {
  return Array.isArray(value.missing) ? value.missing : [];
}

/** The MCP-shaped result (JSON text in content[0]): add `missing` inside that JSON. */
function augmentTextResult(result: Json, denied: Denied[]): unknown {
  const content = result.content;
  const first = Array.isArray(content) ? (content[0] as Json | undefined) : undefined;
  if (typeof first?.text !== "string") return result;
  let parsed: Json;
  try {
    parsed = JSON.parse(first.text) as Json;
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || !("results" in parsed)) return result;
  const missing = denied.map(({ source, hint }) => ({ source, hint }));
  const shown = { ...parsed, missing: [...priorMissing(parsed), ...missing] };
  return {
    ...result,
    content: [
      { type: "text", text: JSON.stringify(shown) },
      ...((content as unknown[]).slice(1) as Json[]),
    ],
  };
}

/** Name grant-denied sources in `missing`, in whatever shape the cell answered. */
function withMissing(result: unknown, denied: Denied[]): unknown {
  if (!denied.length || !result || typeof result !== "object" || Array.isArray(result))
    return result;
  const record = result as Json;
  if ("content" in record) return augmentTextResult(record, denied);
  if (!("results" in record)) return result;
  const missing = denied.map(({ source, hint }) => ({ source, hint }));
  return { ...record, missing: [...priorMissing(record), ...missing] };
}

function capLimit(wanted: number | undefined, caps: (number | undefined)[]): number | undefined {
  const cap = Math.min(...caps.filter((value): value is number => value !== undefined));
  if (!Number.isFinite(cap)) return wanted;
  return wanted === undefined ? cap : Math.min(wanted, cap);
}

async function grantFor(
  operation: LocalReadOperation,
  options: MemoryGrantOptions,
): Promise<UserGrantCheck> {
  return checkLocalReadGrant(
    { user: options.user ?? resolveGrantUser(), operation, now: options.now },
    options.dataDir,
  );
}
const SINCE = { type: ["string", "number"], description: "ms or an ISO time" };

export const MEMORY_TOOLS = [
  {
    name: "memory_lookup",
    description:
      "Search the browser's data / history — open tabs, history, bookmarks, downloads and new-tab top sites — in one call. Sources without a local grant (`graft permissions grant <op>`) or whose Chrome permission is not granted are skipped and named in `missing` with a hint.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 300 },
        sources: { type: "array", items: { enum: SOURCES } },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        since: SINCE,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "memory_top",
    description:
      "Rank the sites (by: site) or site sections (by: path) the user visits most, from browser data / history. Needs a history.top grant (`graft permissions grant history.top`); history.search alone is not enough.",
    inputSchema: {
      type: "object",
      properties: {
        by: { enum: ["site", "path"] },
        match: { type: "string", maxLength: 200 },
        days: { type: "integer", minimum: 1, maximum: 3650 },
        since: SINCE,
        until: SINCE,
        max: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "memory_saved_sites",
    description:
      "The sites the user has mapped in Graft (saved sites), optionally filtered by text, from the browser data / history surface. Needs a savedSites.list grant (`graft permissions grant savedSites.list`).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", maxLength: 200 } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

/** The surfaces with a fixed tool list (every surface but `full` and `mapped`). */
export const FIXED_SURFACES = {
  code: CODE_SURFACE_TOOLS,
  legacy: LEGACY_SURFACE_TOOLS,
  data: MEMORY_TOOLS,
} as const;

export const MEMORY_TOOL_NAMES = new Set(MEMORY_TOOLS.map((tool) => tool.name));

/** Only the listed keys, so a caller cannot slip options the schema leaves out into the cell. */
function pick(args: Json, keys: string[]): Json {
  const picked: Json = {};
  for (const key of keys) if (args[key] !== undefined) picked[key] = args[key];
  return picked;
}

/** The fixed browser_code cell for a browser read; undefined for a tool that needs no browser. */
export function memoryCode(name: string, args: Json = {}): string | undefined {
  if (name === "memory_lookup") {
    const options = { sources: "all", ...pick(args, ["sources", "limit", "since"]) };
    const query = typeof args.query === "string" ? args.query : "";
    return `return await browser.context(${JSON.stringify(query)}, ${JSON.stringify(options)});`;
  }
  if (name === "memory_top") {
    const options = pick(args, ["by", "match", "days", "since", "until", "max"]);
    return `return await browser.history.top(${JSON.stringify(options)});`;
  }
  return undefined;
}

/** Mapped sites matching the query, from the local registry; no browser needed. */
export async function savedSites(
  args: Json = {},
  options: MemoryGrantOptions = {},
): Promise<unknown> {
  const check = await grantFor("savedSites.list", options);
  if (!check.ok) throw new Error(refusalLine(check));
  const text = typeof args.query === "string" ? args.query.toLowerCase() : "";
  const sites = await listSites().catch(() => []);
  return sites.filter((entry) => !text || JSON.stringify(entry).toLowerCase().includes(text));
}

/** The sources a lookup may run: granted ones run, the rest are refused by name. */
async function grantedSources(
  args: Json,
  options: MemoryGrantOptions,
): Promise<{ sources: string[]; denied: Denied[]; limit?: number } | { denied: Denied[] }> {
  const requested = Array.isArray(args.sources) ? args.sources.map(String) : [...SOURCES];
  // Unknown sources keep the old behaviour: the cell itself refuses them, reading nothing.
  if (requested.some((source) => !SOURCES.includes(source)))
    return { sources: requested, denied: [] };
  const checks = await Promise.all(
    requested.map(async (source) => ({
      source,
      operation: SOURCE_OPERATIONS[source] as LocalReadOperation,
      check: await grantFor(SOURCE_OPERATIONS[source] as LocalReadOperation, options),
    })),
  );
  const denied: Denied[] = checks
    .filter(({ check }) => !check.ok)
    .map(({ source, operation, check }) => ({
      source,
      operation,
      hint: (check as Extract<UserGrantCheck, { ok: false }>).hint,
      line: refusalLine(check as Extract<UserGrantCheck, { ok: false }>),
    }));
  const allowed = checks.filter(({ check }) => check.ok);
  if (!allowed.length) return { denied };
  const wanted = typeof args.limit === "number" ? args.limit : undefined;
  const limit = capLimit(
    wanted,
    allowed.map(({ check }) => (check.ok ? check.grant.maxResults : undefined)),
  );
  return {
    sources: allowed.map(({ source }) => source),
    denied,
    ...(limit !== undefined ? { limit } : {}),
  };
}

async function savedSitesResult(args: Json, options: MemoryGrantOptions): Promise<unknown> {
  try {
    const sites = await savedSites(args, options);
    return { content: [{ type: "text", text: JSON.stringify(sites, null, 2) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("PERMISSION_NEEDED:")) return errorResult(message);
    throw error;
  }
}

async function topResult(
  args: Json,
  runCell: (code: string) => Promise<unknown>,
  options: MemoryGrantOptions,
): Promise<unknown> {
  const check = await grantFor("history.top", options);
  if (!check.ok) return errorResult(refusalLine(check));
  const wanted = typeof args.max === "number" ? args.max : undefined;
  const max = capLimit(wanted, [check.grant.maxResults]);
  const capped = max === undefined ? args : { ...args, max };
  return runCell(memoryCode("memory_top", capped) as string);
}

/** Runs one memory tool; anything not on the read-only list is refused. */
export async function memoryCall(
  name: string,
  args: Json,
  runCell: (code: string) => Promise<unknown>,
  options: MemoryGrantOptions = {},
): Promise<unknown> {
  if (!MEMORY_TOOL_NAMES.has(name))
    return {
      content: [
        {
          type: "text",
          text: `${name} is not available: graft mcp --tools data (alias --memory) is read-only`,
        },
      ],
      isError: true,
    };
  if (name === "memory_saved_sites") return savedSitesResult(args, options);
  if (name === "memory_top") return topResult(args, runCell, options);
  const granted = await grantedSources(args, options);
  if (!("sources" in granted))
    return errorResult(granted.denied.map(({ line }) => line).join("\n") || "PERMISSION_NEEDED");
  const picked: Json = { ...args, sources: granted.sources };
  if (granted.limit !== undefined) picked.limit = granted.limit;
  else delete picked.limit;
  const result = await runCell(memoryCode(name, picked) as string);
  return withMissing(result, granted.denied);
}
