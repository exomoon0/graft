// Single scoped agent query MCP tool: `graft_connections`.
// Read-only probe enforcing:
//   - server-side trusted principal (never caller arguments; spoof attempts are rejected)
//   - explicit live grant permission
//   - identity isolation across profiles, origins, and agents
//   - confirmed vs stale vs unknown vs signed_out state handling
//   - zero passwords, raw cookies, bearer tokens, or login secrets in outputs.
import { assertNoConnectionSecrets } from "@graft/protocol";
import { resolveTrustedPrincipal } from "@graft/location";
import { dataDirectory } from "./client.js";
import { probeConnection, queryConnections } from "./connections-query.js";
import { PRINCIPAL_ARG_KEYS } from "./mcp-mapped.js";

type Json = Record<string, unknown>;

export const GRAFT_CONNECTIONS_TOOL = {
  name: "graft_connections",
  description:
    "Single scoped, read-only query of connected sites/profiles for the caller's server-resolved principal. Returns site/profile, permitted account, verification freshness (confirmed, stale, unknown, signed_out), available operations and patches. Enforces explicit permission and profile/origin/agent isolation. Never exposes passwords, cookies, bearer tokens, or other principals.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "check"] },
      site: { type: "string", minLength: 1, maxLength: 253 },
      profile: { type: "string", minLength: 1, maxLength: 120 },
      account: { type: "string", minLength: 1, maxLength: 200 },
      maxAgeSeconds: { type: "integer", minimum: 1, maximum: 86_400 },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export interface ScopedConnectionsDeps {
  dataDir?: string | undefined;
  trustedPrincipal?: string | (() => Promise<string> | string) | undefined;
  boundProfile?: string | undefined;
  now?: number | undefined;
}

function errorReply(text: string): Json {
  return { content: [{ type: "text", text }], isError: true };
}

function okReply(payload: unknown): Json {
  assertNoConnectionSecrets(payload, "graft_connections");
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

function hasSpoofedPrincipalArg(args: Json): string | undefined {
  for (const key of PRINCIPAL_ARG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) return key;
  }
  return undefined;
}

async function resolvePrincipal(deps: ScopedConnectionsDeps, dir: string): Promise<string> {
  if (typeof deps.trustedPrincipal === "function") return await deps.trustedPrincipal();
  if (typeof deps.trustedPrincipal === "string" && deps.trustedPrincipal.trim()) {
    return deps.trustedPrincipal.trim();
  }
  return await resolveTrustedPrincipal(dir);
}

function parseMaxAgeMs(args: Json): number | undefined {
  const raw = args.maxAgeSeconds;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw * 1000 : undefined;
}

function strOpt(args: Json, key: string): string | undefined {
  const raw = args[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Execute the single scoped `graft_connections` read-only MCP query. */
export async function runScopedConnectionsQuery(
  args: Json,
  deps: ScopedConnectionsDeps = {},
): Promise<Json> {
  const spoofKey = hasSpoofedPrincipalArg(args);
  if (spoofKey) {
    return errorReply(
      `PRINCIPAL_SPOOF_REJECTED: "${spoofKey}" is not accepted; principal identity is resolved server-side.`,
    );
  }
  const action = args.action;
  if (action !== "list" && action !== "check") {
    return errorReply('Invalid action: expected "list" or "check".');
  }
  const dir = deps.dataDir ?? dataDirectory();
  const principal = await resolvePrincipal(deps, dir);
  const query = {
    dataDir: dir,
    site: strOpt(args, "site"),
    profile: strOpt(args, "profile"),
    expectedAccount: strOpt(args, "account"),
    scopedPrincipal: principal,
    boundProfile: deps.boundProfile,
    staleAfterMs: parseMaxAgeMs(args),
    now: deps.now,
  };
  try {
    if (action === "list") return okReply(await queryConnections(query));
    if (!query.site) return errorReply('action "check" requires "site".');
    return okReply(await probeConnection({ ...query, site: query.site }));
  } catch (error) {
    return errorReply(error instanceof Error ? error.message : String(error));
  }
}
