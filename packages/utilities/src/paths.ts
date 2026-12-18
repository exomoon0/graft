import { graftDataDirectory } from "@graft/location";
import { resolve } from "node:path";

function envPath(value: string | undefined, fallback: string, cwd = process.cwd()): string {
  const configured = value?.trim();
  return configured ? resolve(cwd, configured) : fallback;
}

/** Default SQLite file for the HTTP response cache, overridable with GRAFT_HTTP_CACHE_DB. */
export function defaultHttpCachePath(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const fallback = resolve(graftDataDirectory({ env }), "utilities", "http-cache.sqlite");
  return envPath(env.GRAFT_HTTP_CACHE_DB, fallback, cwd);
}

/** Default SQLite file for the lease queue, overridable with GRAFT_LEASE_QUEUE_DB. */
export function defaultLeaseQueuePath(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const fallback = resolve(graftDataDirectory({ env }), "utilities", "lease-queue.sqlite");
  return envPath(env.GRAFT_LEASE_QUEUE_DB, fallback, cwd);
}

/** Default SQLite file for the shared per-origin rate limiter, overridable with GRAFT_RATE_LIMIT_DB. */
export function defaultRateLimiterPath(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const fallback = resolve(graftDataDirectory({ env }), "utilities", "rate-limit.sqlite");
  return envPath(env.GRAFT_RATE_LIMIT_DB, fallback, cwd);
}

/** Default snapshot directory for the bundle-diff radar, overridable with GRAFT_BUNDLE_RADAR_DIR. */
export function defaultBundleRadarRoot(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const fallback = resolve(graftDataDirectory({ env }), "utilities", "bundle-diff-radar");
  return envPath(env.GRAFT_BUNDLE_RADAR_DIR, fallback, cwd);
}
