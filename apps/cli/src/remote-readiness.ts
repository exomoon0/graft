// Truthful destination readiness for carrying a task across hosts. It never copies cookies,
// tokens or browser storage: the owner declares an exact site+account carryover mode in a 0600
// policy file, and Graft verifies only that the authorized destination host/profile is online.
// Missing declarations fail safe to a one-time manual /remote-view sign-in.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecretText } from "@graft/protocol";
import { GraftClient, dataDirectory } from "./client.js";
import {
  redactSecrets,
  resolveHostTarget,
  resolveRemoteProfile,
  validateRemoteName,
  type ResolvedRemoteTarget,
} from "./remotes.js";

export const READINESS_STATUSES = [
  "READY_REMOTE_PROFILE",
  "READY_DELEGATED_AUTH",
  "NEEDS_ONE_TIME_REMOTE_SIGNIN",
  "BLOCKED_OFFLINE_HOST",
  "UNSUPPORTED_CARRYOVER",
] as const;
export type RemoteReadinessStatus = (typeof READINESS_STATUSES)[number];

export const CARRYOVER_MODES = [
  "remote-profile",
  "delegated-auth",
  "web-session",
  "unsupported",
] as const;
export type CarryoverMode = (typeof CARRYOVER_MODES)[number];

export interface CarryoverPolicy {
  site: string;
  account: string;
  mode: CarryoverMode;
}

export interface RemoteReadinessScope {
  site: string;
  account: string;
}

export interface DestinationFacts {
  remote: string;
  hostReachable: boolean;
  profile?: string;
  profileConnected: boolean;
  detail?: string;
}

export interface RemoteReadinessHandoff {
  kind: "remote-view";
  request: "HumanRequest";
  route: "exact-tab";
  requestPath: "/remote-view/requests/<id>";
  expected: RemoteReadinessScope;
  call: "bu.handoff(message, {kind: 'auth', wait: true})";
}

export const READINESS_FRAMING = "groundwork-fallback";
export const UNRESOLVED_CONTINUITY_GAP =
  "Browser-wide automatic sign-in continuity (carrying an arbitrary site's Mac Chrome sign-in to the destination so it stays signed in with the Mac asleep without a second interactive login or cookie/token copy) remains unresolved. This readiness check, the generic request/approval lifecycle and the manual /remote-view handoff are groundwork and fallback, not parity.";

export interface RemoteReadinessReport {
  version: 1;
  ok: boolean;
  scope: RemoteReadinessScope;
  destination: {
    remote: string;
    profile?: string;
    hostReachable: boolean;
    profileConnected: boolean;
  };
  status: RemoteReadinessStatus;
  reason: string;
  nextStep: string;
  policySource: "declared" | "default";
  declaredMode?: CarryoverMode;
  framing: typeof READINESS_FRAMING;
  unresolvedGap: string;
  handoff?: RemoteReadinessHandoff;
}

export interface RemoteReadinessOptions {
  name: string;
  site: string;
  account: string;
  profile?: string | undefined;
  dataDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  timeoutMs?: number | undefined;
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
      `Invalid site scope "${scrubSecretText(value)}": use a hostname with an optional port.`,
    );
  return site;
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

function parsePolicyRow(value: unknown, index: number): CarryoverPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid carryover policy scopes[${index}]: expected an object.`);
  const row = value as Record<string, unknown>;
  for (const key of Object.keys(row))
    if (!["site", "account", "mode"].includes(key))
      throw new Error(`Invalid carryover policy scopes[${index}]: unknown field "${key}".`);
  const site = normalizeCarryoverSite(typeof row.site === "string" ? row.site : undefined);
  const account = normalizeCarryoverAccount(
    typeof row.account === "string" ? row.account : undefined,
  );
  const mode = typeof row.mode === "string" ? row.mode : "";
  if (!CARRYOVER_MODES.includes(mode as CarryoverMode))
    throw new Error(
      `Invalid carryover policy scopes[${index}].mode "${scrubSecretText(mode)}": ` +
        `use ${CARRYOVER_MODES.join(", ")}.`,
    );
  return { site, account, mode: mode as CarryoverMode };
}

function parsePolicyRoot(text: string, path: string): unknown[] {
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
    if (!["version", "scopes"].includes(key))
      throw new Error(`Invalid carryover policy in ${path}: unknown field "${key}".`);
  return root.scopes as unknown[];
}

function assertUniquePolicies(policies: CarryoverPolicy[], path: string): void {
  const seen = new Set<string>();
  for (const policy of policies) {
    const key = `${policy.site}\u0000${policy.account}`;
    if (seen.has(key))
      throw new Error(`Invalid carryover policy in ${path}: duplicate scope ${policy.site}.`);
    seen.add(key);
  }
}

export async function readCarryoverPolicies(
  dataDir: string = dataDirectory(),
): Promise<CarryoverPolicy[]> {
  const path = carryoverPolicyPath(dataDir);
  const text = await readPolicyFile(path);
  if (text === undefined) return [];
  const policies = parsePolicyRoot(text, path).map(parsePolicyRow);
  assertUniquePolicies(policies, path);
  return policies;
}

function handoffFor(scope: RemoteReadinessScope): RemoteReadinessHandoff {
  return {
    kind: "remote-view",
    request: "HumanRequest",
    route: "exact-tab",
    requestPath: "/remote-view/requests/<id>",
    expected: { site: scope.site, account: scope.account },
    call: "bu.handoff(message, {kind: 'auth', wait: true})",
  };
}

function readyReport(
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
  status: RemoteReadinessStatus,
  reason: string,
  nextStep: string,
  policy: CarryoverPolicy | undefined,
): RemoteReadinessReport {
  const declared = Boolean(policy);
  return {
    version: 1,
    ok: status === "READY_REMOTE_PROFILE" || status === "READY_DELEGATED_AUTH",
    scope,
    destination: {
      remote: destination.remote,
      ...(destination.profile ? { profile: destination.profile } : {}),
      hostReachable: destination.hostReachable,
      profileConnected: destination.profileConnected,
    },
    status,
    reason,
    nextStep,
    policySource: declared ? "declared" : "default",
    ...(policy ? { declaredMode: policy.mode } : {}),
    framing: READINESS_FRAMING,
    unresolvedGap: UNRESOLVED_CONTINUITY_GAP,
    ...(status === "NEEDS_ONE_TIME_REMOTE_SIGNIN" ? { handoff: handoffFor(scope) } : {}),
  };
}

export function evaluateRemoteReadiness(input: {
  scope: RemoteReadinessScope;
  destination: DestinationFacts;
  policy?: CarryoverPolicy | undefined;
}): RemoteReadinessReport {
  const { scope, destination, policy } = input;
  if (!destination.hostReachable) {
    const detail = destination.detail ? `: ${scrubSecretText(destination.detail)}` : ".";
    return readyReport(
      scope,
      destination,
      "BLOCKED_OFFLINE_HOST",
      `Destination host "${destination.remote}" is unreachable${detail}`,
      `Reconnect "${destination.remote}" (private route and daemon), then rerun readiness; do not switch profiles or hosts.`,
      policy,
    );
  }
  if (!destination.profile || !destination.profileConnected) {
    const profile = destination.profile ?? "(unresolved)";
    return readyReport(
      scope,
      destination,
      "BLOCKED_OFFLINE_HOST",
      `Destination profile "${profile}" is not connected on "${destination.remote}"; refusing to fall back to another profile.`,
      `Connect the authorized Chrome profile on "${destination.remote}" (or fix --profile), then rerun readiness.`,
      policy,
    );
  }
  const mode = policy?.mode ?? "web-session";
  const profileLabel = destination.profile;
  if (mode === "remote-profile")
    return readyReport(
      scope,
      destination,
      "READY_REMOTE_PROFILE",
      `Owner declared a persistent sign-in for ${scope.site} (${scope.account}) on the destination profile; host and profile are reachable.`,
      `Proceed with --host ${destination.remote} --browser ${profileLabel}@${destination.remote}; no second login is needed.`,
      policy,
    );
  if (mode === "delegated-auth")
    return readyReport(
      scope,
      destination,
      "READY_DELEGATED_AUTH",
      `${scope.site} (${scope.account}) is declared delegated-auth; the destination can authorize independently without copying cookies.`,
      `Run the site's official OAuth/device-flow/API-token authorization on ${destination.remote} (profile ${profileLabel}), then continue with the exact host/profile route.`,
      policy,
    );
  if (mode === "unsupported")
    return readyReport(
      scope,
      destination,
      "UNSUPPORTED_CARRYOVER",
      `${scope.site} (${scope.account}) is declared unsupported for carryover without brittle cookie copying (for example a device-bound session).`,
      "Keep the task on the source host, or use the site's supported delegated auth/API on the destination; never copy cookies or replay tokens.",
      policy,
    );
  return readyReport(
    scope,
    destination,
    "NEEDS_ONE_TIME_REMOTE_SIGNIN",
    policy
      ? `${scope.site} (${scope.account}) is a cookie-bound web session; Graft never copies cookies, so the online destination needs one manual sign-in.`
      : `No delegated-auth declaration exists for ${scope.site} (${scope.account}); treating it as a cookie-bound web session that needs one manual sign-in on the destination.`,
    `Open ${scope.site} on ${destination.remote} (profile ${profileLabel}), call bu.handoff(message, {wait: true}) to get the one-tap /remote-view exact-tab link, sign in once on the destination, Hand Back, then resume the durable continuation with the same request id.`,
    policy,
  );
}

function profileEntryMatches(
  entry: { name?: string | undefined; id: string },
  profile: string,
): boolean {
  return entry.name === profile || entry.id === profile || entry.id.startsWith(profile);
}

function connectedProfile(
  health: Record<string, unknown> | undefined,
  browsers: Record<string, unknown> | undefined,
  profile: string,
): { connected: boolean; healthOk: boolean } {
  const raw = Array.isArray(browsers?.browsers)
    ? (browsers.browsers as Record<string, unknown>[])
    : [];
  const entries = raw.map((entry) => ({
    name: typeof entry.name === "string" && entry.name ? entry.name : undefined,
    id: typeof entry.clientInstanceId === "string" ? entry.clientInstanceId : "unknown",
  }));
  const connected = entries.some((entry) => profileEntryMatches(entry, profile));
  const healthOk = health?.extension === true && health?.engine === true;
  return { connected, healthOk };
}

function requireReadinessProfile(
  target: ResolvedRemoteTarget,
  requested: string | undefined,
): string {
  const profile = resolveRemoteProfile(target, requested);
  if (profile) return profile;
  throw new Error(
    `REMOTE_PROFILE_REQUIRED: readiness needs an explicit --profile for remote "${target.name ?? "remote"}" (or pin one with graft remote authorize <name> --profile <profile>).`,
  );
}

async function destinationFacts(
  name: string,
  target: ResolvedRemoteTarget,
  profile: string,
  timeoutMs: number,
): Promise<DestinationFacts> {
  let client: GraftClient | undefined;
  try {
    client = await GraftClient.connect({
      endpoint: target.endpoint,
      token: target.token,
      invite: true,
    });
    const health = await client.health(timeoutMs);
    const browsers = await client.browsers().catch(() => undefined);
    const { connected, healthOk } = connectedProfile(health, browsers, profile);
    if (!healthOk)
      return {
        remote: name,
        hostReachable: true,
        profile,
        profileConnected: false,
        detail: "the destination daemon answered but its extension/engine is not healthy",
      };
    return { remote: name, hostReachable: true, profile, profileConnected: connected };
  } catch (error) {
    return {
      remote: name,
      hostReachable: false,
      profile,
      profileConnected: false,
      detail: redactSecrets(messageOf(error), [target.token]),
    };
  } finally {
    client?.close();
  }
}

export async function assessRemoteReadiness(
  options: RemoteReadinessOptions,
): Promise<RemoteReadinessReport> {
  const dataDir = options.dataDir ?? dataDirectory();
  const env = options.env ?? process.env;
  const scope = {
    site: normalizeCarryoverSite(options.site),
    account: normalizeCarryoverAccount(options.account),
  };
  const name = validateRemoteName(options.name);
  const policies = await readCarryoverPolicies(dataDir);
  const policy = policies.find(
    (entry) => entry.site === scope.site && entry.account === scope.account,
  );
  const target = await resolveHostTarget(name, { dataDir, env });
  const profile = requireReadinessProfile(target, options.profile);
  const destination = await destinationFacts(name, target, profile, options.timeoutMs ?? 5000);
  return evaluateRemoteReadiness({ scope, destination, policy });
}

export function readinessCheckFromReport(report: RemoteReadinessReport): {
  name: "readiness";
  status: "ok" | "fail";
  detail: string;
  fix: string;
  note?: string;
} {
  const ready = report.ok;
  const handoff = report.handoff
    ? ` One-time exact-tab handoff: ${report.handoff.requestPath} (${report.handoff.call}).`
    : "";
  return {
    name: "readiness",
    status: ready ? "ok" : "fail",
    detail: `${report.status}: ${report.reason}`,
    fix: report.nextStep,
    note: `${report.framing}: groundwork + fallback, not parity; ${report.unresolvedGap}${handoff}`,
  };
}

export function formatRemoteReadiness(report: RemoteReadinessReport, json: boolean): string {
  if (json) return JSON.stringify(report, null, 2) + "\n";
  const profile = report.destination.profile ? ` profile ${report.destination.profile}` : "";
  const lines = [
    `${report.ok ? "ok" : "not-ready"} remote ${report.destination.remote}${profile}: ${report.status}`,
    `  scope: ${report.scope.site} account ${report.scope.account} (${report.policySource} policy${report.declaredMode ? `: ${report.declaredMode}` : ""})`,
    `  framing: ${report.framing} (not parity; ${report.unresolvedGap})`,
    `  why: ${report.reason}`,
    `  next: ${report.nextStep}`,
  ];
  if (report.handoff)
    lines.push(
      `  handoff: ${report.handoff.route} ${report.handoff.requestPath} via ${report.handoff.call}`,
    );
  return lines.join("\n") + "\n";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
