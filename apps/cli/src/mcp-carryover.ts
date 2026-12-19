// MCP visibility for explicit scoped per-site session carryover: one structured tool that
// orchestrates local export + remote import through the authenticated daemon links and returns
// only a redacted receipt (never the encrypted envelope or any cookie/storage value).
import { GraftClient, dataDirectory } from "./client.js";
import { resolveLocalCarryoverProfile, runRemoteCarryover } from "./remote-carryover.js";
import { resolveHostTarget } from "./remotes.js";

type Json = Record<string, unknown>;

export const GRAFT_REMOTE_CARRYOVER_TOOL = {
  name: "graft_remote_carryover",
  description:
    "Scoped on-demand per-site session carryover for one explicitly approved HumanRequest on a remote host: export only the approved site's cookies and DOMStorage from a local profile (never a full profile dump), transfer them in an ephemeral AES-256-GCM envelope over the authenticated daemon link, import/reload/verify the remote account, and automatically fall back to a live hand-off view on DBSC/rejection/2FA. profile is optional when exactly one local Chrome profile is connected; with 0 or 2+ connected profiles pass it explicitly. Under carryoverPolicy=ask (default) the first call registers a 15-minute proposal in the destination /approvals page (the CARRYOVER_APPROVAL_REQUIRED error includes its exact clickable link) and fails until the human approves it there; retry the same call to claim the single-use grant. Source export resolves an open tab matching the site on the source profile automatically unless sourceTabId pins one; destination import keeps exact tab enforcement. Receipts are redacted and never contain cookie/storage values.",
  inputSchema: {
    type: "object",
    properties: {
      remote: { type: "string", minLength: 1, maxLength: 64 },
      requestId: { type: "string", minLength: 1, maxLength: 64 },
      site: { type: "string", minLength: 1, maxLength: 253 },
      account: { type: "string", minLength: 1, maxLength: 200 },
      profile: {
        type: "string",
        minLength: 1,
        maxLength: 80,
        description:
          "Local source Chrome profile; optional when exactly one local profile is connected.",
      },
      targetProfile: { type: "string", maxLength: 80 },
      sourceTabId: { type: "integer", minimum: 0, maximum: 2147483647 },
      tabId: { type: "integer", minimum: 0, maximum: 2147483647 },
    },
    required: ["remote", "requestId", "site", "account"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
} as const;

interface CarryoverArgs {
  remote: string;
  requestId: string;
  site: string;
  account: string;
  profile?: string;
  targetProfile?: string;
  sourceTabId?: number;
  tabId?: number;
}

function requiredText(args: Json, key: string): string {
  const value = typeof args[key] === "string" ? args[key].trim() : "";
  if (!value) throw new Error(`graft_remote_carryover needs {remote, requestId, site, account}.`);
  return value;
}

function optionalText(args: Json, key: string): string | undefined {
  return typeof args[key] === "string" && args[key].trim() ? args[key].trim() : undefined;
}

function carryoverArgs(args: Json): CarryoverArgs {
  const profile = optionalText(args, "profile");
  const targetProfile = optionalText(args, "targetProfile");
  return {
    remote: requiredText(args, "remote"),
    requestId: requiredText(args, "requestId"),
    site: requiredText(args, "site"),
    account: requiredText(args, "account"),
    ...(profile ? { profile } : {}),
    ...(targetProfile ? { targetProfile } : {}),
    ...(typeof args.sourceTabId === "number" ? { sourceTabId: args.sourceTabId } : {}),
    ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
  };
}

async function connectRemote(remote: string, dataDir: string): Promise<GraftClient> {
  const target = await resolveHostTarget(remote, { dataDir });
  return GraftClient.connect({
    endpoint: target.endpoint,
    token: target.token,
    invite: target.invite,
  });
}

export async function remoteCarryoverCall(args: Json): Promise<unknown> {
  const input = carryoverArgs(args);
  const dataDir = dataDirectory();
  const local = await GraftClient.connect({});
  let remoteClient: GraftClient | undefined;
  try {
    const profile = await resolveLocalCarryoverProfile(input.profile, () => local.browsers());
    remoteClient = await connectRemote(input.remote, dataDir);
    return await runRemoteCarryover({
      local,
      remote: remoteClient,
      remoteName: input.remote,
      requestId: input.requestId,
      site: input.site,
      account: input.account,
      profile,
      ...(input.targetProfile ? { targetProfile: input.targetProfile } : {}),
      ...(input.sourceTabId !== undefined ? { sourceTabId: input.sourceTabId } : {}),
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      dataDir,
    });
  } finally {
    remoteClient?.close();
    local.close();
  }
}
