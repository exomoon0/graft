import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { ApiIndexClient } from "./api-index-client.js";
import { ApiIndexError, type ManifestSite } from "./api-index-types.js";

const INDEX_USAGE = `Usage: graft index <subcommand> [options]

Direct HTTP API Index client (no browser extension or daemon required):
  graft index list [--source <url>] [--cache-dir <dir>] [--offline] [--json]
  graft index search [query] [--source <url>] [--cache-dir <dir>] [--offline] [--json]
  graft index sync <siteId> [--version <v>] [--allow-fixture] [--offline] [--source <url>] [--cache-dir <dir>] [--json]
  graft index info <siteId> [--version <v>] [--allow-fixture] [--offline] [--source <url>] [--cache-dir <dir>] [--json]
  graft index pin <siteId> <version> [--cache-dir <dir>] [--json]
  graft index unpin <siteId> [--cache-dir <dir>] [--json]
  graft index call <siteId> <opId> [paramsJson] [--version <v>] [--base-url <url>] [--token-env <VAR>] [--allow-fixture] [--offline] [--source <url>] [--cache-dir <dir>] [--json]

Verifies SHA-256 digests, OpenAPI 3.1.1 schemas, and fail-closed safety deltas
(withdrawn operations, expanded hosts, expanded permissions, and writes).`;

function makeClient(args: Args): ApiIndexClient {
  return new ApiIndexClient({
    dataDir: dataDirectory(),
    source: flag(args, "source"),
    cacheDir: flag(args, "cache-dir"),
  });
}

function siteSummaryRow(site: ManifestSite, pins: Record<string, string>): Record<string, unknown> {
  return {
    siteId: site.siteId,
    title: site.title,
    domain: site.domain,
    latestVerifiedVersion: site.latestVerifiedVersion,
    latestCompatibleVersion: site.latestCompatibleVersion,
    pinnedVersion: pins[site.siteId] ?? null,
    versions: Object.keys(site.versions),
  };
}

function matchesQuery(site: ManifestSite, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (site.siteId.toLowerCase().includes(q) || site.title.toLowerCase().includes(q)) return true;
  return Object.values(site.versions).some((ver) =>
    ver.operations.some(
      (op) => op.id.toLowerCase().includes(q) || op.operationId.toLowerCase().includes(q),
    ),
  );
}

async function runListOrSearch(args: Args, query: string): Promise<number> {
  const client = makeClient(args);
  const result = await client.fetchManifest(has(args, "offline"));
  const pins = await client.cache.readPins();
  const sites = Object.values(result.manifest.sites)
    .filter((site) => matchesQuery(site, query))
    .map((site) => siteSummaryRow(site, pins));
  if (has(args, "json")) {
    printJson({
      ok: true,
      cacheStatus: result.cacheStatus,
      stale: result.stale,
      lastSuccessfulCheckUtc: result.lastSuccessfulCheckUtc,
      lastAttemptedCheckUtc: result.lastAttemptedCheckUtc,
      sites,
    });
    return 0;
  }
  if (result.stale) process.stderr.write("Warning: offline mode using cached manifest (stale).\n");
  for (const row of sites)
    out(
      `${String(row.siteId)}  verified=${String(row.latestVerifiedVersion ?? "none")}  compat=${String(row.latestCompatibleVersion ?? "none")}  ${String(row.title)}`,
    );
  out(`Last successful live check: ${result.lastSuccessfulCheckUtc ?? "never"}`);
  return 0;
}

async function runSyncOrInfo(args: Args, siteId: string | undefined): Promise<number> {
  if (!siteId) throw new Error(INDEX_USAGE);
  const client = makeClient(args);
  const resolved = await client.resolveSite(siteId, {
    version: flag(args, "version"),
    allowFixture: has(args, "allow-fixture"),
    offline: has(args, "offline"),
  });
  const summary = {
    ok: true,
    siteId: resolved.siteId,
    version: resolved.version,
    pairDigest: resolved.pairDigest,
    status: resolved.status,
    pinned: resolved.pinned,
    cacheStatus: resolved.cacheStatus,
    stale: resolved.stale,
    lastSuccessfulCheckUtc: resolved.lastSuccessfulCheckUtc,
    lastAttemptedCheckUtc: resolved.lastAttemptedCheckUtc,
    operations: resolved.manifestVersion.operations,
    apiPath: resolved.apiPath,
    skillPath: resolved.skillPath,
  };
  if (has(args, "json")) {
    printJson(summary);
    return 0;
  }
  if (resolved.stale) process.stderr.write("Warning: offline mode using cached pair (stale).\n");
  out(
    `${resolved.siteId}@${resolved.version} (${resolved.status}${resolved.pinned ? ", pinned" : ""})`,
  );
  out(`  pairDigest: ${resolved.pairDigest}`);
  out(`  cache: ${resolved.cacheStatus}`);
  out(`  last successful live check: ${resolved.lastSuccessfulCheckUtc ?? "never"}`);
  for (const op of resolved.manifestVersion.operations)
    out(
      `  - ${op.id} (${op.method} ${op.path}, effect=${op.effect}, auth=${op.accountRequirement})`,
    );
  return 0;
}

async function runPin(
  args: Args,
  siteId: string | undefined,
  version: string | undefined,
): Promise<number> {
  if (!siteId || !version) throw new Error(INDEX_USAGE);
  const client = makeClient(args);
  await client.cache.setPin(siteId, version);
  if (has(args, "json")) printJson({ ok: true, siteId, pinnedVersion: version });
  else out(`Pinned ${siteId} to ${version}.`);
  return 0;
}

async function runUnpin(args: Args, siteId: string | undefined): Promise<number> {
  if (!siteId) throw new Error(INDEX_USAGE);
  const client = makeClient(args);
  const removed = await client.cache.removePin(siteId);
  if (has(args, "json")) printJson({ ok: true, siteId, removed });
  else out(removed ? `Unpinned ${siteId}.` : `${siteId} was not pinned.`);
  return 0;
}

async function runCall(args: Args, rest: string[]): Promise<number> {
  const [siteId, opId, rawParams] = rest;
  if (!siteId || !opId) throw new Error(INDEX_USAGE);
  let params: Record<string, unknown> = {};
  if (rawParams) {
    try {
      params = JSON.parse(rawParams) as Record<string, unknown>;
    } catch {
      throw new Error("paramsJson must be valid JSON object.");
    }
  }
  const tokenEnv = flag(args, "token-env");
  const bearerToken = tokenEnv ? process.env[tokenEnv] : undefined;
  const client = makeClient(args);
  const result = await client.executeOperation(siteId, opId, params, {
    version: flag(args, "version"),
    allowFixture: has(args, "allow-fixture"),
    offline: has(args, "offline"),
    baseUrl: flag(args, "base-url"),
    bearerToken,
  });
  if (has(args, "json")) {
    printJson(result);
    return 0;
  }
  if (result.stale) process.stderr.write("Warning: offline mode using cached pair (stale).\n");
  out(JSON.stringify(result.data, null, 2));
  process.stderr.write(
    `${result.siteId}@${result.version} (${result.pairDigest.slice(0, 19)}..., ${result.cacheStatus}, checked=${result.lastSuccessfulCheckUtc ?? "never"})\n`,
  );
  return 0;
}

const INDEX_HANDLERS: Record<string, (args: Args, rest: string[]) => Promise<number>> = {
  list: (args) => runListOrSearch(args, ""),
  search: (args, rest) => runListOrSearch(args, rest.join(" ")),
  sync: (args, rest) => runSyncOrInfo(args, rest[0]),
  info: (args, rest) => runSyncOrInfo(args, rest[0]),
  pin: (args, rest) => runPin(args, rest[0], rest[1]),
  unpin: (args, rest) => runUnpin(args, rest[0]),
  call: (args, rest) => runCall(args, rest),
};

async function runIndexCommand(args: Args): Promise<number> {
  const [sub = "list", ...rest] = args.positional;
  const handler = INDEX_HANDLERS[sub];
  if (!handler) throw new Error(INDEX_USAGE);
  try {
    return await handler(args, rest);
  } catch (error) {
    if (error instanceof ApiIndexError) {
      if (has(args, "json")) {
        printJson({
          ok: false,
          error: { code: error.code, message: error.message, details: error.details },
        });
      } else {
        process.stderr.write(`${error.message}\n`);
      }
      return error.code === "AUTH_FAILURE" || error.code === "HTML_LOGIN_TRAP" ? 3 : 1;
    }
    throw error;
  }
}

export function indexCommand(): Command {
  return {
    name: "index",
    group: "Explore",
    summary: "discover, verify and call portable API Index entries over direct HTTP",
    help: INDEX_USAGE,
    run: runIndexCommand,
  };
}
