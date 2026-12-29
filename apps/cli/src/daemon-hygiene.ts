// Daemon and CLI hygiene helpers:
// - non-blocking housekeeping cache (whileHeld / noLaunch)
// - warm health-probe fast path
// - validate-before-launch CLI config check
// - bounded shutdown runner
// - --disable-blink-features=FedCm flag check
// - cause-chain outcome_unknown lease-hold audit
// - read-only DevToolsActivePort probe for `graft doctor`

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface HousekeepingCacheOptions<T> {
  ttlMs: number;
  now?: () => number;
  load: () => Promise<T>;
}

export interface HousekeepingReadOptions {
  /** True when a long browser_code cell currently holds a tab lock. */
  whileHeld?: boolean;
  /** True when the caller forbids launching a daemon or browser. */
  noLaunch?: boolean;
  /** Force a fresh load when not held and launch is permitted. */
  force?: boolean;
}

/**
 * Non-blocking housekeeping cache: returns the last good value immediately when
 * a tab lock is held (`whileHeld`) or launching is disabled (`noLaunch`).
 */
export class HousekeepingCache<T> {
  private value: T | undefined;
  private updatedAt = 0;
  private readonly now: () => number;

  constructor(private readonly options: HousekeepingCacheOptions<T>) {
    this.now = options.now ?? Date.now;
  }

  get cached(): T | undefined {
    return this.value;
  }

  async read(opts: HousekeepingReadOptions = {}): Promise<T | undefined> {
    if (opts.whileHeld || opts.noLaunch) return this.value;
    const age = this.now() - this.updatedAt;
    if (!opts.force && this.value !== undefined && age >= 0 && age < this.options.ttlMs) {
      return this.value;
    }
    const fresh = await this.options.load();
    this.value = fresh;
    this.updatedAt = this.now();
    return fresh;
  }
}

export interface WarmHealthSnapshot {
  ok: boolean;
  checkedAt: number;
}

/** Returns true when a cached healthy probe is still warm enough to reuse. */
export function shouldUseWarmHealthProbe(
  snapshot: WarmHealthSnapshot | undefined,
  ttlMs: number,
  now: number = Date.now(),
): boolean {
  if (!snapshot || !snapshot.ok) return false;
  const age = now - snapshot.checkedAt;
  return age >= 0 && age < ttlMs;
}

export interface LaunchConfig {
  port?: number;
  url?: string;
  executablePath?: string;
}

export interface LaunchValidationResult {
  ok: boolean;
  errors: string[];
}

/** Validate CLI launch inputs before spawning a daemon or browser process. */
export function validateLaunchConfig(config: LaunchConfig): LaunchValidationResult {
  const errors: string[] = [];
  if (config.port !== undefined) {
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      errors.push(`invalid port: ${String(config.port)} (expected 1..65535)`);
    }
  }
  if (config.url !== undefined) {
    try {
      const parsed = new URL(config.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        errors.push(`unsupported URL protocol: ${parsed.protocol}`);
      }
    } catch {
      errors.push(`invalid URL: ${config.url}`);
    }
  }
  if (config.executablePath !== undefined && config.executablePath.trim() === "") {
    errors.push("executablePath must not be empty");
  }
  return { ok: errors.length === 0, errors };
}

export interface BoundedShutdownResult {
  completed: boolean;
  timedOut: boolean;
}

/** Run shutdown cleanup with a strict time ceiling so exit never hangs indefinitely. */
export async function runBoundedShutdown(
  task: () => Promise<void>,
  timeoutMs = 3000,
): Promise<BoundedShutdownResult> {
  const budget = Math.max(10, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raced = await Promise.race([
      task().then(() => "done" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), budget);
      }),
    ]);
    return { completed: raced === "done", timedOut: raced === "timeout" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** True when Chrome launch arguments disable FedCM for accurate popup OAuth attribution. */
export function hasFedCmDisabledFlag(commandLines: readonly string[]): boolean {
  for (const line of commandLines) {
    const match = /--disable-blink-features=([^\s]+)/i.exec(line);
    if (!match?.[1]) continue;
    const features = match[1].split(",").map((item) => item.trim().toLowerCase());
    if (features.includes("fedcm")) return true;
  }
  return false;
}

function isOutcomeUnknownRecord(record: {
  code?: unknown;
  message?: unknown;
  outcome?: { code?: unknown };
}): boolean {
  return (
    record.code === "outcome_unknown" ||
    record.outcome?.code === "outcome_unknown" ||
    (typeof record.message === "string" && record.message.includes("outcome_unknown"))
  );
}

/**
 * Walk an error's `cause` chain (cycle-safe, depth-bounded) looking for `outcome_unknown`.
 * Returns true when the lease should be held instead of blindly retrying.
 */
export function hasOutcomeUnknownInChain(error: unknown, maxDepth = 8): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current != null; depth++) {
    if (typeof current === "string") return current.includes("outcome_unknown");
    if (typeof current !== "object" || seen.has(current)) return false;
    seen.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      outcome?: { code?: unknown };
      cause?: unknown;
    };
    if (isOutcomeUnknownRecord(record)) return true;
    current = record.cause;
  }
  return false;
}

export interface DevToolsActivePortProbe {
  found: boolean;
  path: string;
  port?: number;
  wsPath?: string;
}

/**
 * Read-only probe of `<userDataDir>/DevToolsActivePort` for `graft doctor`.
 * Never writes, never connects, and never triggers a Chrome consent prompt.
 */
export async function probeDevToolsActivePort(
  userDataDir: string,
): Promise<DevToolsActivePortProbe> {
  const path = join(userDataDir, "DevToolsActivePort");
  try {
    const raw = await readFile(path, "utf8");
    const [portLine = "", wsLine = ""] = raw.split(/\r?\n/);
    const port = Number(portLine.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { found: false, path };
    }
    const wsPath = wsLine.trim();
    return {
      found: true,
      path,
      port,
      ...(wsPath ? { wsPath } : {}),
    };
  } catch {
    return { found: false, path };
  }
}
