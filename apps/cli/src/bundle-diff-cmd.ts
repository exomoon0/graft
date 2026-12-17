import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";

// `graft bundle-diff`: capture a public frontend snapshot (HTML asset manifest, JS bundle
// hashes, quoted API routes, GraphQL operations, feature-flag tokens) and diff it day over day.
// Only explicit fetches are made; nothing is executed in a browser.

export const BUNDLE_DIFF_HELP = `Usage: graft bundle-diff capture <url> [--root <dir>] [--header 'Name: Value'] [--json]
       graft bundle-diff history <url> [--root <dir>] [--json]

Captures a frontend snapshot for one URL and compares it with the previous stored day:
asset additions/removals/changes, new API routes, GraphQL operations and feature flags.

  --root <dir>       snapshot directory (default: <data dir>/utilities/bundle-diff-radar;
                     GRAFT_BUNDLE_RADAR_DIR overrides the default)
  --header 'N: V'    add one request header to the capture fetch
  --json             print machine-readable JSON`;

export interface BundleDiffDeps {
  stdout(text: string): void;
  stderr(text: string): void;
}

function headerOf(args: Args): Record<string, string> | undefined {
  const raw = flag(args, "header");
  if (raw === undefined) return undefined;
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`--header must be "Name: Value", got "${raw}"`);
  return { [raw.slice(0, colon).trim()]: raw.slice(colon + 1).trim() };
}

function printJson(deps: BundleDiffDeps, value: unknown): void {
  deps.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function printHistory(
  deps: BundleDiffDeps,
  snapshots: import("@graft/utilities").BundleSnapshot[],
  json: boolean,
): void {
  if (json) {
    printJson(deps, snapshots);
    return;
  }
  for (const snapshot of snapshots) {
    deps.stdout(
      `${snapshot.day}\tassets=${snapshot.assets.scripts.length + snapshot.assets.styles.length} ` +
        `api=${snapshot.apiRoutes.length} graphql=${snapshot.graphqlOperations.length} ` +
        `flags=${snapshot.flags.length}\n`,
    );
  }
  if (snapshots.length === 0) deps.stdout("No snapshots.\n");
}

function printCapture(
  deps: BundleDiffDeps,
  result: import("@graft/utilities").CaptureResult,
): void {
  deps.stdout(`snapshot=${result.path} baseline=${result.baselineDay ?? "none"}\n`);
  deps.stdout(
    `assets +${result.diff.addedAssets.length} -${result.diff.removedAssets.length} ` +
      `~${result.diff.changedAssets.length} api +${result.diff.addedApiRoutes.length} ` +
      `-${result.diff.removedApiRoutes.length} graphql ` +
      `+${result.diff.addedGraphqlOperations.length} -${result.diff.removedGraphqlOperations.length} ` +
      `flags +${result.diff.addedFlags.length} -${result.diff.removedFlags.length} ` +
      `htmlChanged=${result.diff.htmlChanged}\n`,
  );
}

/** Runs `graft bundle-diff capture|history`. */
export async function runBundleDiff(
  args: Args,
  deps: BundleDiffDeps = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const action = args.positional[0];
  const url = args.positional[1];
  if (!action || !url || (action !== "capture" && action !== "history")) {
    throw new Error(BUNDLE_DIFF_HELP);
  }
  const mod = await import("@graft/utilities");
  const radar = new mod.BundleDiffRadar({
    root: flag(args, "root") ?? mod.defaultBundleRadarRoot(),
  });
  if (action === "history") {
    printHistory(deps, radar.history(url), has(args, "json"));
    return 0;
  }
  const headers = headerOf(args);
  const result = await radar.capture({
    url,
    ...(headers === undefined ? {} : { headers }),
  });
  if (has(args, "json")) printJson(deps, result);
  else printCapture(deps, result);
  return 0;
}

export function bundleDiffCommand(): Command {
  return {
    name: "bundle-diff",
    group: "Utilities",
    summary: "capture and diff frontend bundles, API routes, GraphQL ops and flags",
    help: BUNDLE_DIFF_HELP,
    run: (args) => runBundleDiff(args),
  };
}
