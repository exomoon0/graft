import { createHash } from "node:crypto";
import { ProfileUsageError, requestedProxyRouting } from "./profile-proxy.js";
import { normalizeLocale, normalizeTimezone } from "./profile-policy.js";
import { validateProfileName } from "./profile-naming.js";
import type { LaunchOptions } from "./profile-manager.js";

export const SHARED_SPACE = "shared";
export const DEFAULT_LEASE_TTL_MS = 5 * 60_000;

export class SpaceUsageError extends Error {
  readonly usage = true;
}

export class SpaceLockedError extends Error {
  readonly code = "SPACE_LOCKED";
  readonly space: string;
  readonly holder: string;
  readonly holderPid: number;
  readonly session: string;
  readonly expiresAt: number;
  readonly expiresAtIso: string;

  constructor(input: {
    space: string;
    holder: string;
    holderPid: number;
    session: string;
    expiresAt: number;
  }) {
    const iso = new Date(input.expiresAt).toISOString();
    super(
      `SPACE_LOCKED: Space "${input.space}" is locked by ${input.holder} ` +
        `(session ${input.session}, pid ${input.holderPid}) until ${iso}. ` +
        `Retry after the lease expires, renew with heartbeat, or release it: graft space stop ${input.space}`,
    );
    this.space = input.space;
    this.holder = input.holder;
    this.holderPid = input.holderPid;
    this.session = input.session;
    this.expiresAt = input.expiresAt;
    this.expiresAtIso = iso;
  }
}

export class SpaceLeaseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export type SpaceKind = "shared" | "isolated";

export interface SpaceRecord {
  name: string;
  kind: SpaceKind;
  profile?: string;
  proxyServer?: string;
  proxyPacUrl?: string;
  timezone?: string;
  locale?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  lastUsedBy?: string;
  lastSession?: string;
  stoppedAt?: number;
}

export interface SpaceLease {
  space: string;
  owner: string;
  ownerPid: number;
  session: string;
  token: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface SpaceLockSummary {
  owner: string;
  ownerPid: number;
  session: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface SpaceInfo extends SpaceRecord {
  locked: boolean;
  lock?: SpaceLockSummary;
  profileStatus?: "running" | "stopped";
  profileReadiness?: string;
}

export interface CreateSpaceOptions {
  isolated?: boolean;
  /** Short alias for --proxy-server. */
  proxy?: string;
  proxyServer?: string;
  proxyPacUrl?: string;
  timezone?: string;
  locale?: string;
}

export interface UseSpaceOptions {
  owner?: string;
  session?: string;
  ttlMs?: number;
  /** Test/API seam: records the pid that owns the lease (default process.pid). */
  ownerPid?: number;
}

export interface UseSpaceResult {
  space: SpaceInfo;
  lease: SpaceLease;
  session: string;
  browser: string | null;
  profile: string | null;
  profileEntry?: unknown;
  renewed: boolean;
  takeover: boolean;
}

export interface StopSpaceResult {
  name: string;
  kind: SpaceKind;
  released: boolean;
  lockCleared: boolean;
  stoppedProfile: boolean;
  profileStop?: unknown;
}

export interface RemoveSpaceResult {
  name: string;
  removed: boolean;
  kind: SpaceKind;
  profile?: string;
  profileRemoved: boolean;
  leaseCleared: boolean;
}

export interface SpaceProfileManager {
  create(name: string): Promise<unknown>;
  ensureRunning?(name: string, options?: LaunchOptions): Promise<unknown>;
  stop(name: string, graceMs?: number): Promise<unknown>;
  remove(name: string): Promise<unknown>;
  list?(): Promise<Array<{ name: string; status?: string; readiness?: string }>>;
}

export interface SpaceManagerDeps {
  dataDir: string;
  profiles?: SpaceProfileManager;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  leaseTtlMs?: number;
  ownerPid?: number;
  /** Explicit database path (default <dataDir>/spaces.sqlite). */
  dbPath?: string;
}

export interface SpaceRow {
  name: string;
  kind: string;
  profile: string | null;
  proxy_server: string | null;
  proxy_pac_url: string | null;
  timezone: string | null;
  locale: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  last_used_by: string | null;
  last_session: string | null;
  stopped_at: number | null;
}

export interface LockRow {
  space: string;
  owner: string;
  owner_pid: number;
  session: string;
  token: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
}

export function validateSpaceName(name: string | undefined): string {
  const checked = String(name ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(checked))
    throw new SpaceUsageError(
      "Usage: graft space <create|use|stop|remove> <name> (a-z, 0-9, - and _, up to 31 characters).",
    );
  return checked;
}

/** The managed profile name bound to an isolated Space; deterministic and <= 32 chars. */
export function spaceProfileName(name: string): string {
  const checked = validateSpaceName(name);
  const natural = `space-${checked}`;
  if (natural.length <= 32) return validateProfileName(natural);
  const digest = createHash("sha256").update(checked).digest("hex").slice(0, 12);
  return validateProfileName(`sp-${digest}`);
}

export function checkedTimezone(value: string | undefined): string | undefined {
  try {
    return normalizeTimezone(value);
  } catch (error) {
    throw new ProfileUsageError(error instanceof Error ? error.message : String(error));
  }
}

export function checkedLocale(value: string | undefined): string | undefined {
  try {
    return normalizeLocale(value);
  } catch (error) {
    throw new ProfileUsageError(error instanceof Error ? error.message : String(error));
  }
}

export function checkedProxy(options: CreateSpaceOptions): {
  proxyServer?: string;
  proxyPacUrl?: string;
} {
  if (options.proxy !== undefined && options.proxyServer !== undefined)
    throw new ProfileUsageError("Pass either --proxy or --proxy-server, not both.");
  const routing = requestedProxyRouting({
    ...(options.proxyServer !== undefined
      ? { proxyServer: options.proxyServer }
      : options.proxy !== undefined
        ? { proxyServer: options.proxy }
        : {}),
    ...(options.proxyPacUrl !== undefined ? { proxyPacUrl: options.proxyPacUrl } : {}),
  });
  if (!routing) return {};
  return {
    ...(routing.proxyServer !== undefined ? { proxyServer: routing.proxyServer } : {}),
    ...(routing.proxyPacUrl !== undefined ? { proxyPacUrl: routing.proxyPacUrl } : {}),
  };
}

export function rowToRecord(row: SpaceRow): SpaceRecord {
  return {
    name: row.name,
    kind: row.kind === "isolated" ? "isolated" : "shared",
    ...(row.profile ? { profile: row.profile } : {}),
    ...(row.proxy_server ? { proxyServer: row.proxy_server } : {}),
    ...(row.proxy_pac_url ? { proxyPacUrl: row.proxy_pac_url } : {}),
    ...(row.timezone ? { timezone: row.timezone } : {}),
    ...(row.locale ? { locale: row.locale } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
    ...(row.last_used_by ? { lastUsedBy: row.last_used_by } : {}),
    ...(row.last_session ? { lastSession: row.last_session } : {}),
    ...(row.stopped_at !== null ? { stoppedAt: row.stopped_at } : {}),
  };
}

export function rowToLease(row: LockRow): SpaceLease {
  return {
    space: row.space,
    owner: row.owner,
    ownerPid: row.owner_pid,
    session: row.session,
    token: row.token,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

export function lockSummary(row: LockRow): SpaceLockSummary {
  return {
    owner: row.owner,
    ownerPid: row.owner_pid,
    session: row.session,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

export { ProfileUsageError };
