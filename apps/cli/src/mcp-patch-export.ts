import type { GraftClient } from "./client.js";
import { chooseMcpSession } from "@graft/protocol";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import { pinnedBrowser } from "./mcp-target-context.js";
import { watcherContext } from "./mcp-principals.js";

// MCP tool `graft_patch_export`: explicitly granted, scoped read/ack access to a patch's named
// export (bound strictly to `(profile, patchId, exportName)`). Returns stable post IDs and
// timestamps only; reading never advances the queue. No posting or scheduling.

type Json = Record<string, unknown>;

export const GRAFT_PATCH_EXPORT_TOOL = {
  name: "graft_patch_export",
  description:
    "Manage and read explicitly granted named exports from installed patches (boosts), bound strictly to (profile, patchId, exportName). Reading returns stable { postId, savedAt } entries only (never arbitrary GM storage) and never advances the queue; ack advances only the scoped watermark after draft persistence. No posting or scheduling.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "grant", "revoke", "read", "ack"] },
      profile: { type: "string", minLength: 1, maxLength: 120 },
      patchId: { type: "string", minLength: 1, maxLength: 128 },
      exportName: { type: "string", minLength: 1, maxLength: 64 },
      entries: {
        type: "array",
        items: {
          type: "object",
          properties: {
            postId: { type: "string", minLength: 1, maxLength: 200 },
            savedAt: { type: "string", minLength: 1, maxLength: 64 },
          },
          required: ["postId", "savedAt"],
          additionalProperties: false,
        },
      },
      browser: { type: "string", maxLength: 80 },
      session: { type: "string", maxLength: 120 },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

function requireString(args: Json, key: string): string {
  const value = typeof args[key] === "string" ? (args[key] as string).trim() : "";
  if (!value) throw new Error(`graft_patch_export requires "${key}" for this action.`);
  return value;
}

export function buildPatchExportCode(args: Json): string {
  const action = requireString(args, "action");
  if (action === "list") {
    const profile = typeof args.profile === "string" ? args.profile.trim() : "";
    return profile
      ? `return await browser.boosts.exportList(${JSON.stringify(profile)})`
      : "return await browser.boosts.exportList()";
  }
  const profile = requireString(args, "profile");
  const patchId = requireString(args, "patchId");
  if (action === "revoke") {
    const exportName = typeof args.exportName === "string" ? args.exportName.trim() : "";
    const payload = exportName ? { profile, patchId, exportName } : { profile, patchId };
    return `return await browser.boosts.exportRevoke(${JSON.stringify(payload)})`;
  }
  const exportName = requireString(args, "exportName");
  if (action === "grant")
    return `return await browser.boosts.exportGrant(${JSON.stringify({
      profile,
      patchId,
      exportName,
    })})`;
  if (action === "read")
    return `return await browser.boosts.exportRead(${JSON.stringify({
      profile,
      patchId,
      exportName,
    })})`;
  if (action === "ack") {
    if (!Array.isArray(args.entries))
      throw new Error('graft_patch_export "ack" requires an "entries" array.');
    const entries = args.entries.map((item) => {
      const rec = (item ?? {}) as Json;
      return {
        postId: requireString(rec, "postId"),
        savedAt: requireString(rec, "savedAt"),
      };
    });
    return `return await browser.boosts.exportAck(${JSON.stringify({
      profile,
      patchId,
      exportName,
      entries,
    })})`;
  }
  throw new Error(`Unknown graft_patch_export action: ${action}`);
}

export async function patchExportCall(
  args: Json,
  graft: () => Promise<GraftClient>,
  defaultSession = "mcp",
  signal?: AbortSignal,
): Promise<unknown> {
  const code = buildPatchExportCode(args);
  const requestedBrowser =
    typeof args.browser === "string" && args.browser.trim() ? args.browser.trim() : undefined;
  const browser = await pinnedBrowser(requestedBrowser);
  const client = await graft();
  const reply = await client.tool(
    {
      kind: "core.tool.call",
      tool: "browser_code",
      session: chooseMcpSession(args.session, defaultSession),
      arguments: { code },
      watcherPrincipal: watcherContext().owner.principal,
      ...browser,
      ...(adBlockOptedOutByEnv(adBlockEnvValue()) ? { adBlock: false } : {}),
    },
    undefined,
    signal,
  );
  const output = ((reply.content as { text?: string }[] | undefined) ?? [])
    .map((part) => part.text ?? "")
    .join("");
  if (reply.isError === true) throw new Error(output || "graft_patch_export failed.");
  return JSON.parse(output || "null") as unknown;
}
