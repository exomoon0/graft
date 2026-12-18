// Owner declarations for cross-host carryover: exact host+profile+site+account rows in a 0600
// JSON file (or written atomically via `graft remote declare`), never cookies or tokens.
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecretText } from "@graft/protocol";
import { dataDirectory } from "./client.js";
import { validateRemoteName, validateRemoteProfile } from "./remotes.js";

export const CARRYOVER_MODES = [
  "remote-profile",
  "delegated-auth",
  "web-session",
  "unsupported",
] as const;
export type CarryoverMode = (typeof CARRYOVER_MODES)[number];

export const CARRYOVER_POLICY_VALUES = ["ask", "allow", "off"] as const;
export type CarryoverApprovalPolicy = (typeof CARRYOVER_POLICY_VALUES)[number];

export interface CarryoverPolicyDocument {
  policy: CarryoverApprovalPolicy;
  excludedSites: string[];
}

export interface CarryoverPolicy {
  site: string;
  account: string;
  mode: CarryoverMode;
  /** Exact destination host (remote name) this declaration is bound to, when provided. */
  host?: string;
  /** Exact destination profile this declaration is bound to, when provided. */
  profile?: string;
}

const SITE_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;

export function normalizeCarryoverSite(raw: string | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Readiness needs an explicit --site <hostname>.");
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`Invalid site URL: ${value}`);
    }
    if (url.username || url.password) throw new Error("Site scope must not include credentials.");
    return normalizeSiteHost(url.host);
  }
  if (/\s/.test(value) || value.includes("/") || value.includes("?"))
    throw new Error("Site scope must be a bare hostname (or an http(s) origin without a path).");
  return normalizeSiteHost(value);
}

function normalizeSiteHost(value: string): string {
  const site = value.trim().toLowerCase().replace(/\.$/, "");
  if (!site || site.length > 253 || site.includes("..") || !SITE_PATTERN.test(site))
    throw new Error(
      `Invalid site scope "${scrubSecretTextSafe(value)}": use a hostname with an optional port.`,
    );
  return site;
}

function scrubSecretTextSafe(value: string): string {
  return scrubSecretText(value);
}

export function normalizeCarryoverAccount(raw: string | undefined): string {
  const account = String(raw ?? "")
    .trim()
    .replace(/\s+/g, " ");
  if (!account) throw new Error("Readiness needs an explicit --account <account>.");
  if (account.length > 200) throw new Error("Account scope must be 200 characters or fewer.");
  for (const char of account) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127)
      throw new Error("Account scope must be printable text without control characters.");
  }
  return scrubSecretText(account);
}

export function carryoverPolicyPath(dataDir: string = dataDirectory()): string {
  return join(dataDir, "remote-carryover.json");
}

async function readPolicyFile(path: string): Promise<string | undefined> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read carryover policy ${path}.`, { cause: error });
  }
  if (info.isSymbolicLink()) throw new Error(`Refusing ${path}: it is a symbolic link.`);
  if (!info.isFile()) throw new Error(`Refusing ${path}: it is not a regular file.`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    throw new Error(
      `Refusing ${path}: mode ${(info.mode & 0o777).toString(8)} is readable by others; it must be 600.`,
    );
  return readFile(path, "utf8");
}

function policyRowRecord(value: unknown, index: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid carryover policy scopes[${index}]: expected an object.`);
  return value as Record<string, unknown>;
}

function assertPolicyRowKeys(row: Record<string, unknown>, index: number): void {
  for (const key of Object.keys(row))
    if (!["site", "account", "mode", "host", "profile"].includes(key))
      throw new Error(`Invalid carryover policy scopes[${index}]: unknown field "${key}".`);
}

function parsePolicyMode(value: unknown, index: number): CarryoverMode {
  const mode = typeof value === "string" ? value : "";
  if (!CARRYOVER_MODES.includes(mode as CarryoverMode))
    throw new Error(
      `Invalid carryover policy scopes[${index}].mode "${scrubSecretText(mode)}": ` +
        `use ${CARRYOVER_MODES.join(", ")}.`,
    );
  return mode as CarryoverMode;
}

function parsePolicyHost(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return validateRemoteName(typeof value === "string" ? value : undefined);
}

function parsePolicyProfile(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return validateRemoteProfile(typeof value === "string" ? value : undefined);
}

function parsePolicyRow(value: unknown, index: number): CarryoverPolicy {
  const row = policyRowRecord(value, index);
  assertPolicyRowKeys(row, index);
  const site = normalizeCarryoverSite(typeof row.site === "string" ? row.site : undefined);
  const account = normalizeCarryoverAccount(
    typeof row.account === "string" ? row.account : undefined,
  );
  const mode = parsePolicyMode(row.mode, index);
  const host = parsePolicyHost(row.host);
  const profile = parsePolicyProfile(row.profile);
  return {
    site,
    account,
    mode,
    ...(host ? { host } : {}),
    ...(profile ? { profile } : {}),
  };
}

function parsePolicyExcludedSites(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new Error(`Invalid carryover policy in ${path}: excludedSites must be a list.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string")
      throw new Error(
        `Invalid carryover policy in ${path}: excludedSites entries must be strings.`,
      );
    const site = normalizeCarryoverExclusionSite(item);
    if (!out.includes(site)) out.push(site);
  }
  return out;
}

function parsePolicySetting(value: unknown, path: string): CarryoverApprovalPolicy {
  if (value === undefined) return "ask";
  if (
    typeof value !== "string" ||
    !CARRYOVER_POLICY_VALUES.includes(value as CarryoverApprovalPolicy)
  )
    throw new Error(
      `Invalid carryover policy in ${path}: policy must be one of ${CARRYOVER_POLICY_VALUES.join(", ")}.`,
    );
  return value as CarryoverApprovalPolicy;
}

function parsePolicyRoot(
  text: string,
  path: string,
): { scopes: unknown[]; excludedSites: string[]; policy: CarryoverApprovalPolicy } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid carryover policy in ${path}: not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`Invalid carryover policy in ${path}: expected an object.`);
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1 || !Array.isArray(root.scopes))
    throw new Error(`Invalid carryover policy in ${path}: expected version 1 and scopes[].`);
  for (const key of Object.keys(root))
    if (!["version", "scopes", "excludedSites", "policy"].includes(key))
      throw new Error(`Invalid carryover policy in ${path}: unknown field "${key}".`);
  return {
    scopes: root.scopes as unknown[],
    excludedSites: parsePolicyExcludedSites(root.excludedSites, path),
    policy: parsePolicySetting(root.policy, path),
  };
}

/** Normalizes one site-exclusion entry to a bare lowercase hostname (no port). */
export function normalizeCarryoverExclusionSite(raw: string | undefined): string {
  const value = String(raw ?? "")
    .trim()
    .replace(/^\*\./, "");
  const site = normalizeCarryoverSite(value);
  return site.replace(/:\d+$/, "");
}

function policyKey(policy: Pick<CarryoverPolicy, "site" | "account" | "host" | "profile">): string {
  return [policy.host ?? "", policy.profile ?? "", policy.site, policy.account].join("\u0000");
}

function assertUniquePolicies(policies: CarryoverPolicy[], path: string): void {
  const seen = new Set<string>();
  for (const policy of policies) {
    const key = policyKey(policy);
    if (seen.has(key))
      throw new Error(
        `Invalid carryover policy in ${path}: duplicate scope ${policy.site} (${policy.account}).`,
      );
    seen.add(key);
  }
}

async function readPolicyDocument(dataDir: string): Promise<{
  scopes: CarryoverPolicy[];
  excludedSites: string[];
  policy: CarryoverApprovalPolicy;
}> {
  const path = carryoverPolicyPath(dataDir);
  const text = await readPolicyFile(path);
  if (text === undefined) return { scopes: [], excludedSites: [], policy: "ask" };
  const parsed = parsePolicyRoot(text, path);
  const scopes = parsed.scopes.map(parsePolicyRow);
  assertUniquePolicies(scopes, path);
  return { scopes, excludedSites: parsed.excludedSites, policy: parsed.policy };
}

export async function readCarryoverPolicies(
  dataDir: string = dataDirectory(),
): Promise<CarryoverPolicy[]> {
  return (await readPolicyDocument(dataDir)).scopes;
}

/** Explicit site-exclusion list from the same 0600 carryover policy file. */
export async function readCarryoverExclusions(
  dataDir: string = dataDirectory(),
): Promise<string[]> {
  return (await readPolicyDocument(dataDir)).excludedSites;
}

export async function readCarryoverPolicyDocument(
  dataDir: string = dataDirectory(),
): Promise<CarryoverPolicyDocument> {
  const document = await readPolicyDocument(dataDir);
  return { policy: document.policy, excludedSites: document.excludedSites };
}

async function writePolicyDocument(
  scopes: readonly CarryoverPolicy[],
  excludedSites: readonly string[],
  dataDir: string,
  policy: CarryoverApprovalPolicy = "ask",
): Promise<string> {
  const validated = scopes.map((policy, index) => parsePolicyRow(policy, index));
  assertUniquePolicies(validated, carryoverPolicyPath(dataDir));
  const path = carryoverPolicyPath(dataDir);
  const excluded = [...new Set(excludedSites.map((site) => normalizeCarryoverExclusionSite(site)))];
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = {
    version: 1,
    scopes: validated,
    ...(excluded.length ? { excludedSites: excluded } : {}),
    ...(policy !== "ask" ? { policy } : {}),
  };
  await writeFile(temporary, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
  return path;
}

/** Writes validated declarations atomically with mode 0600 (never hand-edited JSON). */
export async function writeCarryoverPolicies(
  policies: readonly CarryoverPolicy[],
  dataDir: string = dataDirectory(),
): Promise<string> {
  const existing = await readPolicyDocument(dataDir).catch(() => ({
    scopes: [],
    excludedSites: [],
    policy: "ask" as const,
  }));
  return writePolicyDocument(policies, existing.excludedSites, dataDir, existing.policy);
}

/** Writes the explicit site-exclusion list while preserving declarations. */
export async function writeCarryoverExclusions(
  excludedSites: readonly string[],
  dataDir: string = dataDirectory(),
): Promise<string[]> {
  const existing = await readPolicyDocument(dataDir).catch(() => ({
    scopes: [],
    excludedSites: [],
    policy: "ask" as const,
  }));
  const normalized = [
    ...new Set(excludedSites.map((site) => normalizeCarryoverExclusionSite(site))),
  ];
  await writePolicyDocument(existing.scopes, normalized, dataDir, existing.policy);
  return normalized;
}

/** Writes the carryover policy and/or exclusion list, preserving declarations. */
export async function writeCarryoverPolicyDocument(
  patch: { policy?: CarryoverApprovalPolicy; excludedSites?: readonly string[] },
  dataDir: string = dataDirectory(),
): Promise<CarryoverPolicyDocument> {
  const existing = await readPolicyDocument(dataDir).catch(() => ({
    scopes: [],
    excludedSites: [],
    policy: "ask" as const,
  }));
  const policy = patch.policy ?? existing.policy;
  if (!CARRYOVER_POLICY_VALUES.includes(policy))
    throw new Error(`policy must be one of ${CARRYOVER_POLICY_VALUES.join(", ")}.`);
  const normalized = [
    ...new Set(
      (patch.excludedSites ?? existing.excludedSites).map((site) =>
        normalizeCarryoverExclusionSite(site),
      ),
    ),
  ];
  await writePolicyDocument(existing.scopes, normalized, dataDir, policy);
  return { policy, excludedSites: normalized };
}

export async function excludeCarryoverSite(
  site: string,
  dataDir: string = dataDirectory(),
): Promise<string[]> {
  const normalized = normalizeCarryoverExclusionSite(site);
  const existing = await readCarryoverExclusions(dataDir);
  return writeCarryoverExclusions([...existing, normalized], dataDir);
}

export async function unexcludeCarryoverSite(
  site: string,
  dataDir: string = dataDirectory(),
): Promise<string[]> {
  const normalized = normalizeCarryoverExclusionSite(site);
  const existing = await readCarryoverExclusions(dataDir);
  return writeCarryoverExclusions(
    existing.filter((item) => item !== normalized),
    dataDir,
  );
}

/** Adds or replaces one exact host+profile+site+account declaration without hand-editing JSON. */
export async function declareCarryoverPolicy(
  input: {
    name: string;
    site: string;
    account: string;
    mode: CarryoverMode;
    profile: string;
  },
  dataDir: string = dataDirectory(),
): Promise<CarryoverPolicy> {
  if (!CARRYOVER_MODES.includes(input.mode))
    throw new Error(`mode must be one of ${CARRYOVER_MODES.join(", ")}.`);
  if (!input.profile?.trim())
    throw new Error(
      "declareCarryoverPolicy needs profile to bind the exact host+profile+site+account.",
    );
  const policy: CarryoverPolicy = {
    site: normalizeCarryoverSite(input.site),
    account: normalizeCarryoverAccount(input.account),
    mode: input.mode,
    host: validateRemoteName(input.name),
    profile: validateRemoteProfile(input.profile),
  };
  const existing = await readCarryoverPolicies(dataDir);
  const key = policyKey(policy);
  const next = [...existing.filter((entry) => policyKey(entry) !== key), policy];
  await writeCarryoverPolicies(next, dataDir);
  return policy;
}
