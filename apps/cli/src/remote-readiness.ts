// Truthful destination readiness for carrying a task across hosts. It never copies cookies,
// tokens or browser storage: the owner declares an exact host+profile+site+account carryover
// mode in a 0600 policy file (or via `graft remote declare`), and Graft verifies transport,
// browser, authorization and the real observed account state separately. Missing declarations
// and unobserved accounts fail safe to a one-time manual /remote-view sign-in.
import { scrubSecretText } from "@graft/protocol";
import { GraftClient, dataDirectory } from "./client.js";
import {
  CARRYOVER_MODES,
  carryoverPolicyPath,
  declareCarryoverPolicy,
  excludeCarryoverSite,
  normalizeCarryoverAccount,
  normalizeCarryoverExclusionSite,
  normalizeCarryoverSite,
  readCarryoverExclusions,
  readCarryoverPolicies,
  unexcludeCarryoverSite,
  writeCarryoverExclusions,
  writeCarryoverPolicies,
  type CarryoverMode,
  type CarryoverPolicy,
} from "./remote-carryover-policy.js";
export {
  CARRYOVER_MODES,
  carryoverPolicyPath,
  declareCarryoverPolicy,
  excludeCarryoverSite,
  normalizeCarryoverAccount,
  normalizeCarryoverExclusionSite,
  normalizeCarryoverSite,
  readCarryoverExclusions,
  readCarryoverPolicies,
  unexcludeCarryoverSite,
  writeCarryoverExclusions,
  writeCarryoverPolicies,
  type CarryoverMode,
  type CarryoverPolicy,
};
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

export const READINESS_STATES = ["Available", "Verified", "Needs attention", "Unknown"] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

export interface RemoteReadinessScope {
  site: string;
  account: string;
}

export interface ObservedSiteAccountFacts {
  signedIn: boolean | "unknown";
  account?: string;
  accounts?: string[];
  evidence?: string[];
  observedAt?: string;
}

export interface DestinationFacts {
  remote: string;
  hostReachable: boolean;
  profile?: string;
  profileConnected: boolean;
  healthOk?: boolean;
  detail?: string;
  /** Real observed site-account facts from the destination profile, when available. */
  observedAccount?: ObservedSiteAccountFacts;
}

export interface ReadinessDimension {
  state: ReadinessState;
  detail: string;
}

export interface RemoteReadinessDimensions {
  transport: ReadinessDimension;
  browser: ReadinessDimension;
  authorization: ReadinessDimension;
  account: ReadinessDimension;
}

export interface RemoteReadinessBinding {
  host: string;
  profile?: string;
  site: string;
  account: string;
}

export interface RemoteReadinessDeclaration {
  mode: CarryoverMode;
  host?: string;
  profile?: string;
  /** True when the declaration names the exact host+profile+site+account. */
  bound: boolean;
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
    healthOk?: boolean;
    observedAccount?: ObservedSiteAccountFacts;
  };
  status: RemoteReadinessStatus;
  reason: string;
  nextStep: string;
  policySource: "declared" | "default";
  declaredMode?: CarryoverMode;
  declaration?: RemoteReadinessDeclaration;
  binding: RemoteReadinessBinding;
  dimensions: RemoteReadinessDimensions;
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

function policyApplies(
  policy: CarryoverPolicy | undefined,
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
): CarryoverPolicy | undefined {
  if (!policy) return undefined;
  // Declarations bind the exact host+profile+site+account; unbound legacy rows fail safe.
  if (!policy.host || !policy.profile) return undefined;
  if (policy.site !== scope.site || policy.account !== scope.account) return undefined;
  if (policy.host !== destination.remote.toLowerCase()) return undefined;
  if (policy.profile !== destination.profile) return undefined;
  return policy;
}

function accountDimension(
  scope: RemoteReadinessScope,
  observed: ObservedSiteAccountFacts | undefined,
): ReadinessDimension {
  if (!observed)
    return {
      state: "Unknown",
      detail: `No observed sign-in fact for ${scope.site} on the destination profile.`,
    };
  if (observed.signedIn === "unknown")
    return {
      state: "Unknown",
      detail: observed.evidence?.length
        ? `Sign-in state could not be observed (${observed.evidence.join("; ")}).`
        : `Sign-in state for ${scope.site} could not be observed.`,
    };
  if (observed.signedIn === false)
    return {
      state: "Needs attention",
      detail: `The destination profile is signed out of ${scope.site}.`,
    };
  const wanted = scope.account.trim().toLowerCase();
  const seen = [observed.account, ...(observed.accounts ?? [])]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim());
  if (seen.length) {
    const matched = seen.some(
      (value) => value.toLowerCase() === wanted || value.toLowerCase().includes(wanted),
    );
    return matched
      ? {
          state: "Verified",
          detail: `Observed ${scope.site} signed in as ${scope.account} on the destination profile.`,
        }
      : {
          state: "Needs attention",
          detail: `Observed ${scope.site} account ${seen.join(", ")}, expected ${scope.account}.`,
        };
  }
  return {
    state: "Available",
    detail: `Observed ${scope.site} signed in, but the account could not be matched to ${scope.account}.`,
  };
}

function authorizationDimension(
  policy: CarryoverPolicy | undefined,
  excluded: boolean,
): ReadinessDimension {
  if (excluded)
    return {
      state: "Needs attention",
      detail: "This site is on the explicit carryover exclusion list; carryover fails closed.",
    };
  if (!policy)
    return {
      state: "Unknown",
      detail: "No carryover declaration matches this exact host, profile, site and account.",
    };
  if (policy.mode === "unsupported")
    return {
      state: "Needs attention",
      detail: "Declared unsupported for carryover without brittle cookie copying.",
    };
  return {
    state: "Verified",
    detail: `Declared ${policy.mode} bound to ${policy.host}/${policy.profile}/${policy.site}/${policy.account}.`,
  };
}

function reportBase(
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
  policy: CarryoverPolicy | undefined,
  dimensions: RemoteReadinessDimensions,
): Omit<RemoteReadinessReport, "ok" | "status" | "reason" | "nextStep" | "handoff"> {
  const binding: RemoteReadinessBinding = {
    host: destination.remote,
    ...(destination.profile ? { profile: destination.profile } : {}),
    site: scope.site,
    account: scope.account,
  };
  const declaration: RemoteReadinessDeclaration | undefined = policy
    ? {
        mode: policy.mode,
        ...(policy.host ? { host: policy.host } : {}),
        ...(policy.profile ? { profile: policy.profile } : {}),
        bound: true,
      }
    : undefined;
  return {
    version: 1,
    scope,
    destination: {
      remote: destination.remote,
      ...(destination.profile ? { profile: destination.profile } : {}),
      hostReachable: destination.hostReachable,
      profileConnected: destination.profileConnected,
      ...(destination.healthOk !== undefined ? { healthOk: destination.healthOk } : {}),
      ...(destination.observedAccount ? { observedAccount: destination.observedAccount } : {}),
    },
    policySource: policy ? "declared" : "default",
    ...(policy?.mode ? { declaredMode: policy.mode } : {}),
    ...(declaration ? { declaration } : {}),
    binding,
    dimensions,
    framing: READINESS_FRAMING,
    unresolvedGap: UNRESOLVED_CONTINUITY_GAP,
  };
}

interface StatusDecision {
  status: RemoteReadinessStatus;
  reason: string;
  nextStep: string;
}

function offlineDecision(
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
  dimensions: RemoteReadinessDimensions,
): StatusDecision | undefined {
  if (!destination.hostReachable)
    return {
      status: "BLOCKED_OFFLINE_HOST",
      reason: dimensions.transport.detail,
      nextStep: `Reconnect "${destination.remote}" (private route and daemon), then rerun readiness; do not switch profiles or hosts.`,
    };
  if (!destination.profile || !destination.profileConnected || destination.healthOk === false)
    return {
      status: "BLOCKED_OFFLINE_HOST",
      reason: dimensions.browser.detail,
      nextStep: `Connect the authorized Chrome profile on "${destination.remote}" (or fix --profile), then rerun readiness.`,
    };
  return undefined;
}

function declaredModeDecision(
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
  policy: CarryoverPolicy | undefined,
  dimensions: RemoteReadinessDimensions,
): StatusDecision | undefined {
  const mode = policy?.mode;
  const profile = destination.profile ?? "(unresolved)";
  if (mode === "unsupported")
    return {
      status: "UNSUPPORTED_CARRYOVER",
      reason: `${scope.site} (${scope.account}) is declared unsupported for carryover without brittle cookie copying (for example a device-bound session).`,
      nextStep:
        "Keep the task on the source host, or use the site's supported delegated auth/API on the destination; never copy cookies or replay tokens.",
    };
  if (mode === "delegated-auth")
    return {
      status: "READY_DELEGATED_AUTH",
      reason: `${scope.site} (${scope.account}) is declared delegated-auth; the destination can authorize independently without copying cookies.`,
      nextStep: `Run the site's official OAuth/device-flow/API-token authorization on ${destination.remote} (profile ${profile}), then continue with the exact host/profile route.`,
    };
  if (mode === "remote-profile" && dimensions.account.state === "Verified")
    return {
      status: "READY_REMOTE_PROFILE",
      reason: `${dimensions.account.detail} Host and authorized profile are reachable.`,
      nextStep: `Proceed with --host ${destination.remote} --browser ${profile}@${destination.remote}; no second login is needed.`,
    };
  return undefined;
}

function statusDecision(
  scope: RemoteReadinessScope,
  destination: DestinationFacts,
  policy: CarryoverPolicy | undefined,
  dimensions: RemoteReadinessDimensions,
  excluded: boolean,
): StatusDecision {
  if (excluded)
    return {
      status: "UNSUPPORTED_CARRYOVER",
      reason: `${scope.site} is on the explicit carryover exclusion list; sensitive sites fail closed.`,
      nextStep:
        "Keep the task on the source host or use the site's supported delegated auth/API; remove the exclusion only if you intend to allow scoped carryover.",
    };
  const offline = offlineDecision(scope, destination, dimensions);
  if (offline) return offline;
  const declared = declaredModeDecision(scope, destination, policy, dimensions);
  if (declared) return declared;
  const profile = destination.profile ?? "(unresolved)";
  const mode = policy?.mode;
  const reason =
    mode === "remote-profile"
      ? `Owner declared a persistent sign-in for ${scope.site} (${scope.account}) on the destination profile, but the account is not verified (${dimensions.account.detail})`
      : policy
        ? `${scope.site} (${scope.account}) is a cookie-bound web session; Graft never copies cookies, so the online destination needs one manual sign-in.`
        : `No delegated-auth declaration exists for ${scope.site} (${scope.account}); treating it as a cookie-bound web session that needs one manual sign-in on the destination.`;
  return {
    status: "NEEDS_ONE_TIME_REMOTE_SIGNIN",
    reason,
    nextStep: `Open ${scope.site} on ${destination.remote} (profile ${profile}), call bu.handoff(message, {wait: true}) to get the one-tap /remote-view exact-tab link, sign in once on the destination, Hand Back, then resume the durable continuation with the same request id.`,
  };
}

function siteExcludedBy(site: string, excludedSites: readonly string[]): boolean {
  const host = normalizeCarryoverExclusionSite(site);
  return excludedSites.some((raw) => {
    const excluded = normalizeCarryoverExclusionSite(raw);
    return host === excluded || host.endsWith(`.${excluded}`);
  });
}

export function evaluateRemoteReadiness(input: {
  scope: RemoteReadinessScope;
  destination: DestinationFacts;
  policy?: CarryoverPolicy | undefined;
  excludedSites?: readonly string[] | undefined;
}): RemoteReadinessReport {
  const { scope, destination } = input;
  const policy = policyApplies(input.policy, scope, destination);
  const excluded = siteExcludedBy(scope.site, input.excludedSites ?? []);
  const transport: ReadinessDimension = destination.hostReachable
    ? { state: "Available", detail: `Destination host "${destination.remote}" answered.` }
    : {
        state: "Needs attention",
        detail: `Destination host "${destination.remote}" is unreachable${
          destination.detail ? `: ${scrubSecretText(destination.detail)}` : "."
        }`,
      };
  const dimensions: RemoteReadinessDimensions = {
    transport,
    browser: browserDimension(destination),
    authorization: authorizationDimension(policy, excluded),
    account: accountDimension(scope, destination.observedAccount),
  };
  const base = reportBase(scope, destination, policy, dimensions);
  const decision = statusDecision(scope, destination, policy, dimensions, excluded);
  return {
    ...base,
    ok: decision.status === "READY_REMOTE_PROFILE" || decision.status === "READY_DELEGATED_AUTH",
    status: decision.status,
    reason: decision.reason,
    nextStep: decision.nextStep,
    ...(decision.status === "NEEDS_ONE_TIME_REMOTE_SIGNIN" ? { handoff: handoffFor(scope) } : {}),
  };
}

function browserDimension(destination: DestinationFacts): ReadinessDimension {
  if (!destination.hostReachable)
    return {
      state: "Unknown",
      detail: "Browser state could not be observed while the host is offline.",
    };
  if (!destination.profile)
    return { state: "Needs attention", detail: "No authorized profile was resolved." };
  if (destination.healthOk === false)
    return {
      state: "Needs attention",
      detail: "Destination daemon answered, but its extension/engine is not healthy.",
    };
  if (destination.profileConnected)
    return {
      state: "Available",
      detail: `Profile "${destination.profile}" is connected on "${destination.remote}".`,
    };
  return {
    state: "Needs attention",
    detail: `Profile "${destination.profile}" is not connected on "${destination.remote}"; refusing to fall back to another profile.`,
  };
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

function observedSignedIn(value: unknown): boolean | "unknown" {
  if (value === true) return true;
  if (value === false) return false;
  return "unknown";
}

function observedStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === "string").slice(0, 20);
  return list.length ? list : undefined;
}

function parseObservedAccount(value: unknown): ObservedSiteAccountFacts | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const accounts = observedStringList(record.accounts);
  const evidence = observedStringList(record.evidence);
  const account =
    typeof record.account === "string" ? scrubSecretText(record.account).slice(0, 200) : undefined;
  const observedAt =
    typeof record.observedAt === "string" ? record.observedAt.slice(0, 60) : undefined;
  return {
    signedIn: observedSignedIn(record.signedIn),
    ...(account ? { account } : {}),
    ...(accounts ? { accounts } : {}),
    ...(evidence ? { evidence } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

async function destinationFacts(
  name: string,
  target: ResolvedRemoteTarget,
  profile: string,
  scope: RemoteReadinessScope,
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
        healthOk: false,
        detail: "the destination daemon answered but its extension/engine is not healthy",
      };
    const observed = await client
      .siteAccount({ site: scope.site, account: scope.account, profile }, timeoutMs)
      .then((reply) => (reply.ok === true ? parseObservedAccount(reply.observed) : undefined))
      .catch(() => undefined);
    return {
      remote: name,
      hostReachable: true,
      profile,
      profileConnected: connected,
      healthOk: true,
      ...(observed ? { observedAccount: observed } : {}),
    };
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
  const excludedSites = await readCarryoverExclusions(dataDir);
  const target = await resolveHostTarget(name, { dataDir, env });
  const profile = requireReadinessProfile(target, options.profile);
  const policy = policies.find(
    (entry) =>
      entry.site === scope.site &&
      entry.account === scope.account &&
      entry.host === name &&
      entry.profile === profile,
  );
  const destination = await destinationFacts(
    name,
    target,
    profile,
    scope,
    options.timeoutMs ?? 5000,
  );
  return evaluateRemoteReadiness({ scope, destination, policy, excludedSites });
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
  const dims = report.dimensions;
  const lines = [
    `${report.ok ? "ok" : "not-ready"} remote ${report.destination.remote}${profile}: ${report.status}`,
    `  binding: host ${report.binding.host}${report.binding.profile ? ` profile ${report.binding.profile}` : ""} site ${report.binding.site} account ${report.binding.account}`,
    `  transport: ${dims.transport.state} — ${dims.transport.detail}`,
    `  browser: ${dims.browser.state} — ${dims.browser.detail}`,
    `  authorization: ${dims.authorization.state} — ${dims.authorization.detail}`,
    `  account: ${dims.account.state} — ${dims.account.detail}`,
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
