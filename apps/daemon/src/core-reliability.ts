import { dispatcherGuardStatus } from "./dispatcher-guard.js";
import { originRateLimiterStatus } from "./origin-rate-limit.js";

function wakeGuardField(): Record<string, unknown> | undefined {
  const status = dispatcherGuardStatus();
  if (!status) return undefined;
  return {
    generation: status.generation,
    checks: status.checks,
    resets: status.resets,
    running: status.running,
    lastCheckAt: status.lastCheckAt,
    lastReset: status.lastReset
      ? {
          reason: status.lastReset.reason,
          at: status.lastReset.at,
          generation: status.lastReset.generation,
          previousGeneration: status.lastReset.previousGeneration,
          previousRequests: status.lastReset.previousRequests,
          detail: status.lastReset.detail.slice(0, 500),
        }
      : null,
    dispatcher: {
      generation: status.dispatcher.generation,
      requests: status.dispatcher.requests,
      errors: status.dispatcher.errors,
      activeSockets: status.dispatcher.activeSockets,
      closed: status.dispatcher.closed,
    },
  };
}

function rateLimiterField(): Record<string, unknown> | undefined {
  const status = originRateLimiterStatus();
  if (!status) return undefined;
  return {
    origins: status.origins,
    blocked: status.blocked,
    maxOrigins: status.maxOrigins,
    retentionMs: status.retentionMs,
    windowMs: status.windowMs,
    maxRequests: status.maxRequests,
  };
}

/** Optional health-result fields for the wake guard and shared limiter (no URLs or IPs). */
export function terminateClients(clients: Iterable<{ terminate(): void }>): number {
  let closed = 0;
  for (const client of [...clients]) {
    client.terminate();
    closed += 1;
  }
  return closed;
}

export function resetCoreConnections(
  clients: Iterable<{ terminate(): void }>,
  remote?: { resetConnections(): number },
  remoteView?: { resetConnections(): number },
): number {
  return (
    terminateClients(clients) +
    (remote?.resetConnections() ?? 0) +
    (remoteView?.resetConnections() ?? 0)
  );
}

export function coreReliabilityFields(): Record<string, unknown> {
  const wakeGuard = wakeGuardField();
  const rateLimiter = rateLimiterField();
  return {
    ...(wakeGuard ? { wakeGuard } : {}),
    ...(rateLimiter ? { rateLimiter } : {}),
  };
}
