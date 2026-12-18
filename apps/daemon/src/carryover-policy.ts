// Daemon-side read of the owner carryover policy (<dataDir>/remote-carryover.json): exact
// host+profile+site+account declarations plus the explicit site-exclusion list. Missing file
// means no declarations and no exclusions; symlinks, loose modes, unknown fields/modes and
// malformed rows fail closed. No cookie or token is ever stored here.
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CarryoverError } from "./carryover-errors.js";
import { isSiteExcluded, normalizeExclusionSiteSafe } from "./site-carryover-policy-helpers.js";
import type { CarryoverScope } from "./site-carryover-scope.js";

export const DAEMON_CARRYOVER_MODES = [
  "remote-profile",
  "delegated-auth",
  "web-session",
  "unsupported",
] as const;
export type DaemonCarryoverMode = (typeof DAEMON_CARRYOVER_MODES)[number];

export interface DaemonCarryoverRow {
  site: string;
  account: string;
  mode: DaemonCarryoverMode;
  host?: string;
  profile?: string;
}

export const DAEMON_CARRYOVER_POLICIES = ["ask", "allow", "off"] as const;
export type DaemonCarryoverPolicySetting = (typeof DAEMON_CARRYOVER_POLICIES)[number];

export interface DaemonCarryoverPolicy {
  scopes: DaemonCarryoverRow[];
  excludedSites: string[];
  policy: DaemonCarryoverPolicySetting;
}

export function daemonCarryoverPolicyPath(dataDir: string): string {
  return join(dataDir, "remote-carryover.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExcludedSites(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new Error(`Invalid carryover policy in ${path}: excludedSites must be a list.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string")
      throw new Error(
        `Invalid carryover policy in ${path}: excludedSites entries must be strings.`,
      );
    const normalized = normalizeExclusionSiteSafe(item);
    if (!normalized)
      throw new Error(`Invalid carryover policy in ${path}: invalid excluded site "${item}".`);
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function assertRowKeys(row: Record<string, unknown>, index: number, path: string): void {
  for (const key of Object.keys(row))
    if (!["site", "account", "mode", "host", "profile"].includes(key))
      throw new Error(
        `Invalid carryover policy in ${path}: scopes[${index}] has unknown field "${key}".`,
      );
}

function requireRowString(
  row: Record<string, unknown>,
  key: "site" | "account",
  index: number,
  path: string,
): string {
  const value = row[key];
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Invalid carryover policy in ${path}: scopes[${index}].${key} is required.`);
  return value.trim();
}

function optionalRowString(
  row: Record<string, unknown>,
  key: "host" | "profile",
  index: number,
  path: string,
): string | undefined {
  const value = row[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    throw new Error(
      `Invalid carryover policy in ${path}: scopes[${index}].${key} must be a string.`,
    );
  return value.trim() || undefined;
}

function parseRowMode(value: unknown, index: number, path: string): DaemonCarryoverMode {
  if (typeof value !== "string" || !DAEMON_CARRYOVER_MODES.includes(value as DaemonCarryoverMode))
    throw new Error(`Invalid carryover policy in ${path}: scopes[${index}].mode is invalid.`);
  return value as DaemonCarryoverMode;
}

function parseRow(value: unknown, index: number, path: string): DaemonCarryoverRow {
  if (!isObject(value))
    throw new Error(`Invalid carryover policy in ${path}: scopes[${index}] must be an object.`);
  assertRowKeys(value, index, path);
  const site = requireRowString(value, "site", index, path).toLowerCase();
  const account = requireRowString(value, "account", index, path);
  const mode = parseRowMode(value.mode, index, path);
  const host = optionalRowString(value, "host", index, path)?.toLowerCase();
  const profile = optionalRowString(value, "profile", index, path);
  return {
    site,
    account,
    mode,
    ...(host ? { host } : {}),
    ...(profile ? { profile } : {}),
  };
}

function parsePolicySetting(value: unknown, path: string): DaemonCarryoverPolicySetting {
  if (value === undefined) return "ask";
  if (
    typeof value !== "string" ||
    !DAEMON_CARRYOVER_POLICIES.includes(value as DaemonCarryoverPolicySetting)
  )
    throw new Error(
      `Invalid carryover policy in ${path}: policy must be one of ${DAEMON_CARRYOVER_POLICIES.join(", ")}.`,
    );
  return value as DaemonCarryoverPolicySetting;
}

function parsePolicyText(text: string, path: string): DaemonCarryoverPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Invalid carryover policy in ${path}: not valid JSON.`);
  }
  if (!isObject(parsed))
    throw new Error(`Invalid carryover policy in ${path}: expected an object.`);
  for (const key of Object.keys(parsed))
    if (!["version", "scopes", "excludedSites", "policy"].includes(key))
      throw new Error(`Invalid carryover policy in ${path}: unknown field "${key}".`);
  if (parsed.version !== 1 || !Array.isArray(parsed.scopes))
    throw new Error(`Invalid carryover policy in ${path}: expected version 1 and scopes[].`);
  const scopes = parsed.scopes.map((row, index) => parseRow(row, index, path));
  const excludedSites = parseExcludedSites(parsed.excludedSites, path);
  const policy = parsePolicySetting(parsed.policy, path);
  return { scopes, excludedSites, policy };
}

export function envExcludedSites(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.GRAFT_CARRYOVER_EXCLUDED_SITES;
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((item) => normalizeExclusionSiteSafe(item))
    .filter((item): item is string => Boolean(item));
}

async function readStoredPolicy(dataDir: string): Promise<DaemonCarryoverPolicy> {
  const path = daemonCarryoverPolicyPath(dataDir);
  let text: string | undefined;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`Refusing ${path}: it is a symbolic link.`);
    if (!info.isFile()) throw new Error(`Refusing ${path}: it is not a regular file.`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      throw new Error(
        `Refusing ${path}: mode ${(info.mode & 0o777).toString(8)} is readable by others; it must be 600.`,
      );
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return text === undefined
    ? { scopes: [], excludedSites: [], policy: "ask" }
    : parsePolicyText(text, path);
}

/** Reads the owner policy and merges the environment exclusion list; absent file is empty. */
export async function readDaemonCarryoverPolicy(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DaemonCarryoverPolicy> {
  const policy = await readStoredPolicy(dataDir);
  for (const site of envExcludedSites(env))
    if (!policy.excludedSites.includes(site)) policy.excludedSites.push(site);
  return policy;
}

/** Updates the daemon carryover policy and/or exclusion list atomically at mode 0600. */
export async function writeDaemonCarryoverPolicy(
  dataDir: string,
  patch: { policy?: DaemonCarryoverPolicySetting; excludedSites?: readonly string[] },
): Promise<DaemonCarryoverPolicy> {
  const existing = await readStoredPolicy(dataDir);
  const policy = patch.policy ?? existing.policy;
  if (!DAEMON_CARRYOVER_POLICIES.includes(policy))
    throw new Error(`policy must be one of ${DAEMON_CARRYOVER_POLICIES.join(", ")}.`);
  const excludedSites: string[] = [];
  for (const raw of patch.excludedSites ?? existing.excludedSites) {
    const normalized = normalizeExclusionSiteSafe(raw);
    if (!normalized) throw new Error(`Invalid excluded site "${raw}".`);
    if (!excludedSites.includes(normalized)) excludedSites.push(normalized);
  }
  const path = daemonCarryoverPolicyPath(dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = {
    version: 1,
    scopes: existing.scopes,
    ...(excludedSites.length ? { excludedSites } : {}),
    ...(policy !== "ask" ? { policy } : {}),
  };
  await writeFile(temporary, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
  return { scopes: existing.scopes, excludedSites, policy };
}

/** Applies exclusions and declared modes to one exact target scope; fail closed. */
export function assertCarryoverPolicyAllows(input: {
  policy: DaemonCarryoverPolicy;
  scope: CarryoverScope;
  host: string;
  profile: string;
}): void {
  const { policy, scope, host, profile } = input;
  if (policy.policy === "off")
    throw new CarryoverError("UNSUPPORTED_CARRYOVER", "carryover is turned off in settings");
  if (isSiteExcluded(scope.host, policy.excludedSites))
    throw new CarryoverError("SITE_EXCLUDED", `${scope.site} is on the carryover exclusion list`);
  const account = scope.account?.trim();
  const match = policy.scopes.find(
    (row) =>
      row.site === scope.site &&
      row.host === host &&
      row.profile === profile &&
      (!account || row.account === account),
  );
  if (!match) return;
  if (match.mode === "unsupported")
    throw new CarryoverError(
      "UNSUPPORTED_CARRYOVER",
      `${scope.site} (${match.account}) is declared unsupported for carryover`,
    );
  if (match.mode === "delegated-auth")
    throw new CarryoverError(
      "UNSUPPORTED_CARRYOVER",
      `${scope.site} (${match.account}) is declared delegated-auth; use its official authorization instead of cookie carryover`,
    );
}

export function carryoverPolicyExcluded(policy: DaemonCarryoverPolicy, host: string): boolean {
  return isSiteExcluded(host, policy.excludedSites);
}
