import { wrapErrorBoundary, type BoundaryOptions } from "@graft/protocol";
import { CATALOG_SEARCH_TOOL } from "./catalog.js";

// The default `graft mcp` surface: one primary tool and one discovery tool, whatever the number
// of mapped sites.
//   browser_code   run JS in the persistent browser realm to completion (done | error). A cell
//                  that blocks on human.handoff stays blocked in Chrome until the user acts,
//                  then continues — there is no paused handle to resume.
//   catalog_search find a mapped operation or saved ability by text; site.<domain>.* inside code
//                  runs it, and the typed signature is one catalog_search away
// The older three-tool surface (browser_code, graft_find, graft_call) stays reachable with
// `--tools legacy` (alias `five`); `--tools all` lists every browser tool and mapped tool.

type Json = Record<string, unknown>;

/** The one primary tool: run code in the user's Chrome to completion. */
export const BROWSER_CODE_TOOL = {
  name: "browser_code",
  description:
    "Run JavaScript in the user's real Chrome, in a persistent realm: browser.*, page.*, site.*, human.*, mcp.* and help(topic). Variables survive between calls. Returns done or error; a cell that needs the user (a passkey, a fingerprint, a code) waits in Chrome until they finish, then continues. browser.identity.connection() names the connected hostName, profileName and clientInstanceId even with no tabs; browser.liveView is the read-only rows/frames viewer; browser.handoff(tab, {bind?, publicUrl?, ttlSeconds?}) opens an interactive single-use hand-off viewer; browser.handoff({kind:'auth', site, account}) returns one link to one sign-in card whose human click approves active-session carryover or manual sign-in. Find a site's typed operations or a saved ability with catalog_search, then call it as site.<domain>.<operation>(params) (or site.run(name, inputs)).",
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", minLength: 1 },
      session: { type: "string", description: "REPL to use; default per client." },
      timeoutMs: {
        type: "integer",
        minimum: 1000,
        maximum: 600000,
        description: "Cell deadline in ms (default 60000, max 600000).",
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
} as const;

/** The default surface: strictly the primary tool and the catalog search. */
export const CODE_SURFACE_TOOLS = [BROWSER_CODE_TOOL, CATALOG_SEARCH_TOOL] as const;

/** What `graft mcp` served by default before Code Mode: kept whole behind `--tools legacy` (alias `five`). */
export const LEGACY_SURFACE_TOOLS = [
  {
    name: "browser_code",
    description:
      "Run JavaScript in the user's real Chrome, in a persistent realm: browser.*, page.*, site.*, human.*, mcp.* and help(topic). Variables survive between calls. Returns done or error; a cell that needs the user waits in Chrome until they finish, then continues. browser.identity.connection() names the connected host/profile; browser.liveView is read-only while browser.handoff(tab, {...}) opens an interactive hand-off viewer and browser.handoff({kind:'auth', site, account}) opens one unified sign-in card link.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", minLength: 1 },
        session: { type: "string", description: "REPL to use; default per client." },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 600000,
          description: "Cell deadline in ms (default 60000, max 600000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "graft_find",
    description:
      "{query}: up to 8 refs (mapped site operations, abilities, compiled clients). {ref}: its .d.ts, effect and an example; site:<site> gives the whole typed client.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        ref: { type: "string", maxLength: 300 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "graft_call",
    description:
      "Run a mapped operation or ability by ref with params, with the user's logins and no model.",
    inputSchema: {
      type: "object",
      properties: { ref: { type: "string", minLength: 1 }, params: { type: "object" } },
      required: ["ref"],
      additionalProperties: false,
    },
  },
] as const;

export const CODE_SURFACE_NAMES: ReadonlySet<string> = new Set(
  CODE_SURFACE_TOOLS.map((tool) => tool.name),
);

/** The legacy surface's names, so a legacy client's calls still reach their handlers. */
export const LEGACY_SURFACE_NAMES: ReadonlySet<string> = new Set(
  LEGACY_SURFACE_TOOLS.map((tool) => tool.name),
);

export function errorResult(
  error: unknown,
  options: BoundaryOptions & { boundary?: boolean } = {},
): Json {
  const raw = error instanceof Error ? error.message : String(error);
  const text = options.boundary === false ? raw : wrapErrorBoundary(raw, options);
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}
