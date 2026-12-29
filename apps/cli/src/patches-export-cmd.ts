import { flag, has, type Args } from "browserkit/dist/args.js";
import type { DaemonHost } from "./host.js";

// CLI handler for `graft patches export <list|grant|revoke|read|ack>`.
// Bound strictly to (profile, patchId, exportName) via the extension's boost export store.
// Reads never advance the queue; acks are explicit after successful draft persistence only.

export interface PatchExportDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  runInBrowser(code: string): Promise<unknown>;
}

export const PATCHES_EXPORT_USAGE = `Usage: graft patches export list [--profile <name>] [--browser <profile>] [--json]
       graft patches export grant <patchId> --export <name> --profile <name> [--browser <profile>] [--json]
       graft patches export revoke <patchId> [--export <name>] --profile <name> [--browser <profile>] [--json]
       graft patches export read <patchId> --export <name> --profile <name> [--browser <profile>] [--json]
       graft patches export ack <patchId> --export <name> --profile <name> --entries '<json>' [--browser <profile>] [--json]`;

function requireValue(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(message);
  return trimmed;
}

function parseEntriesFlag(raw: string): Array<{ postId: string; savedAt: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("--entries must be a JSON array of { postId, savedAt } objects.");
  }
  if (!Array.isArray(parsed))
    throw new Error("--entries must be a JSON array of { postId, savedAt } objects.");
  return parsed.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new Error("Each entry in --entries must be a { postId, savedAt } object.");
    const rec = item as Record<string, unknown>;
    const postId = typeof rec.postId === "string" ? rec.postId.trim() : "";
    const savedAt = typeof rec.savedAt === "string" ? rec.savedAt.trim() : "";
    if (!postId || !savedAt)
      throw new Error("Each entry in --entries requires non-empty postId and savedAt strings.");
    return { postId, savedAt };
  });
}

function printResult(deps: PatchExportDeps, value: unknown, json: boolean): void {
  deps.stdout(json ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`);
}

function buildExportCall(
  sub: string | undefined,
  patchIdArg: string | undefined,
  args: Args,
): string | undefined {
  if (!sub || sub === "list") {
    const profile = flag(args, "profile")?.trim();
    return profile
      ? `return await browser.boosts.exportList(${JSON.stringify(profile)})`
      : "return await browser.boosts.exportList()";
  }
  const patchId = requireValue(patchIdArg, PATCHES_EXPORT_USAGE);
  const profile = requireValue(flag(args, "profile"), "--profile <name> is required.");
  if (sub === "revoke") {
    const exportName = flag(args, "export")?.trim();
    const payload = exportName ? { profile, patchId, exportName } : { profile, patchId };
    return `return await browser.boosts.exportRevoke(${JSON.stringify(payload)})`;
  }
  if (sub === "grant" || sub === "read") {
    const exportName = requireValue(flag(args, "export"), "--export <name> is required.");
    const method = sub === "grant" ? "exportGrant" : "exportRead";
    return `return await browser.boosts.${method}(${JSON.stringify({
      profile,
      patchId,
      exportName,
    })})`;
  }
  if (sub === "ack") {
    const exportName = requireValue(flag(args, "export"), "--export <name> is required.");
    const entries = parseEntriesFlag(
      requireValue(flag(args, "entries"), "--entries '<json>' is required."),
    );
    return `return await browser.boosts.exportAck(${JSON.stringify({
      profile,
      patchId,
      exportName,
      entries,
    })})`;
  }
  return undefined;
}

export async function runPatchesExport(args: Args, deps: PatchExportDeps): Promise<number> {
  const sub = args.positional[1];
  const patchIdArg = args.positional[2];
  const json = has(args, "json");
  try {
    const call = buildExportCall(sub, patchIdArg, args);
    if (!call) {
      deps.stderr(`${PATCHES_EXPORT_USAGE}\n`);
      return 2;
    }
    printResult(deps, await deps.runInBrowser(call), json);
    return 0;
  } catch (error) {
    deps.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export function hostPatchExportDeps(host: DaemonHost): Pick<PatchExportDeps, "runInBrowser"> {
  return {
    runInBrowser: (code) => host.runInBrowser(code, { session: "cli" }),
  };
}
