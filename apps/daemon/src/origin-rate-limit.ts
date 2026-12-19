import { join, resolve } from "node:path";
import {
  OriginRateLimiter,
  defaultRateLimiterPath,
  isLoopbackUrl,
  type OriginRateLimiterStatus,
  type RateLimitDecision,
} from "@graft/utilities";

let shared: OriginRateLimiter | undefined;
let owned = false;

function logLine(line: string): void {
  process.stderr.write(`[graft-ratelimit] ${line}\n`);
}

/** Install the daemon's one shared limiter (the runtime does this at startup). */
export function useOriginRateLimiter(limiter: OriginRateLimiter | undefined): void {
  if (owned && shared && shared !== limiter) shared.close();
  shared = limiter;
  owned = false;
}

/** The shared limiter, when the daemon has opened it. */
export function originRateLimiter(): OriginRateLimiter | undefined {
  return shared;
}

/** Open the daemon's one shared limiter; a second caller gets the same instance. */
export function sharedOriginRateLimiter(dataDir?: string): OriginRateLimiter {
  if (shared) return shared;
  const path = dataDir
    ? resolve(dataDir, "utilities", "rate-limit.sqlite")
    : defaultRateLimiterPath();
  shared = new OriginRateLimiter({ path, log: logLine });
  owned = true;
  return shared;
}

/** Close the lazily-created shared limiter; an injected limiter is owned by its caller. */
export function closeSharedOriginRateLimiter(): void {
  if (!owned) return;
  const limiter = shared;
  shared = undefined;
  owned = false;
  limiter?.close();
}

/** The shared limiter's bounded status, for structured health output. */
export function originRateLimiterStatus(): OriginRateLimiterStatus | undefined {
  return shared?.status();
}

function rateLimitTarget(value: Record<string, unknown>): string {
  return typeof value.url === "string" ? value.url : "";
}

function rateLimitHeaders(value: Record<string, unknown>): Record<string, string> | undefined {
  if (typeof value.retryAfter !== "string" || !value.retryAfter.trim()) return undefined;
  return { "retry-after": value.retryAfter };
}

function rateLimitRecordOptions(
  value: Record<string, unknown>,
): { retryAfterMs?: number } | undefined {
  if (typeof value.retryAfterMs !== "number" || !Number.isFinite(value.retryAfterMs)) {
    return undefined;
  }
  return { retryAfterMs: Math.max(0, value.retryAfterMs) };
}

function recordRateLimit(
  limiter: OriginRateLimiter,
  value: Record<string, unknown>,
): RateLimitDecision {
  const url = rateLimitTarget(value);
  const status = Number(value.status ?? 0);
  const headers = rateLimitHeaders(value);
  const options = rateLimitRecordOptions(value);
  return limiter.recordResponse(url, Number.isFinite(status) ? status : 0, headers, options ?? {});
}

/**
 * Host requests from browser code: acquire before a site fetch, record its status after.
 * `{rateLimit: "acquire"|"record"|"status"|"clear", ...}`. Loopback is always a no-op.
 */
export function rateLimitRequest(request: unknown): Promise<unknown> | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
  const value = request as Record<string, unknown>;
  if (typeof value.rateLimit !== "string") return undefined;
  return handleRateLimit(value);
}

async function handleRateLimit(value: Record<string, unknown>): Promise<unknown> {
  const action = value.rateLimit;
  if (action === "status") {
    return { status: originRateLimiterStatus() ?? null };
  }
  const limiter = originRateLimiter() ?? sharedOriginRateLimiter();
  if (action === "acquire") {
    const lease = await limiter.acquire(rateLimitTarget(value));
    return {
      ok: true,
      origin: lease.origin,
      loopback: lease.loopback,
      waitedMs: lease.waitedMs,
      allowedAt: lease.allowedAt,
    };
  }
  if (action === "record") {
    return { ok: true, decision: recordRateLimit(limiter, value) };
  }
  if (action === "clear") {
    const target = rateLimitTarget(value);
    return { ok: true, cleared: limiter.clear(target ? target : undefined) };
  }
  throw new Error(`UNKNOWN_RATE_LIMIT_ACTION: ${action}`);
}

/** Origin key for a mapped site or URL, when it is a public origin. */
export function rateLimitSiteUrl(site: string | undefined, url?: string): string | undefined {
  const candidate = (site ?? url ?? "").trim();
  if (!candidate) return undefined;
  const withScheme = candidate.includes("://") ? candidate : `https://${candidate}`;
  try {
    const origin = new URL(withScheme).origin;
    if (isLoopbackUrl(origin)) return undefined;
    return origin;
  } catch {
    return undefined;
  }
}

/** A watcher must not reserve a network slot before its persisted block clears. */
export function watcherRateDeadline(
  limiter: OriginRateLimiter | undefined,
  urls: readonly string[],
): number {
  let until = 0;
  for (const url of urls) until = Math.max(until, limiter?.blockedUntil?.(url) ?? 0);
  return until;
}

/** A bounded status line for diagnostics and tests; no URL or path is ever included. */
export function rateLimitOriginPath(dataDir: string): string {
  return join(resolve(dataDir), "utilities", "rate-limit.sqlite");
}
