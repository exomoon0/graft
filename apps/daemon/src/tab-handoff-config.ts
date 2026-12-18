// Hand-off timing and reconnect-grace limits, shared by the relay and its core handler.
export const HANDOFF_DEFAULT_TTL_MS = 10 * 60_000;
export const HANDOFF_MAX_TTL_MS = 60 * 60_000;
export const HANDOFF_MIN_TTL_MS = 5_000;
export const HANDOFF_DEFAULT_RECONNECT_GRACE_MS = 60_000;
export const HANDOFF_MAX_RECONNECT_GRACE_MS = 60 * 60_000;

export function clampTtl(ttlSeconds: unknown): number {
  const seconds = typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) ? ttlSeconds : 0;
  const ms = seconds > 0 ? seconds * 1000 : HANDOFF_DEFAULT_TTL_MS;
  return Math.min(HANDOFF_MAX_TTL_MS, Math.max(HANDOFF_MIN_TTL_MS, Math.round(ms)));
}

export function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function clampReconnectGraceSeconds(seconds: unknown): number {
  const value = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 60;
  return Math.min(HANDOFF_MAX_RECONNECT_GRACE_MS, Math.max(0, Math.round(value * 1000)));
}

export function resolveReconnectGraceMs(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (explicit !== undefined && Number.isFinite(explicit))
    return Math.min(HANDOFF_MAX_RECONNECT_GRACE_MS, Math.max(0, Math.round(explicit)));
  const rawMs = env.GRAFT_HANDOFF_RECONNECT_GRACE_MS?.trim();
  if (rawMs) {
    const value = Number(rawMs);
    if (!Number.isFinite(value) || value < 0)
      throw new Error("GRAFT_HANDOFF_RECONNECT_GRACE_MS must be a non-negative number");
    return Math.min(HANDOFF_MAX_RECONNECT_GRACE_MS, Math.round(value));
  }
  const rawSeconds = env.GRAFT_HANDOFF_RECONNECT_GRACE_SECONDS?.trim();
  if (rawSeconds) return clampReconnectGraceSeconds(Number(rawSeconds));
  return HANDOFF_DEFAULT_RECONNECT_GRACE_MS;
}
