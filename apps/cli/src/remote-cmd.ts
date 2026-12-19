import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { GraftClient, dataDirectory } from "./client.js";
import {
  addRemote,
  authorizeRemote,
  listRemotes,
  redactSecrets,
  removeRemote,
  resolveHostTarget,
  revokeRemote,
  tokenSourceOf,
  validateRemoteName,
} from "./remotes.js";
import { runRemoteDoctor } from "./remote-doctor.js";
import {
  assessRemoteReadiness,
  declareCarryoverPolicy,
  excludeCarryoverSite,
  formatRemoteReadiness,
  readCarryoverExclusions,
  unexcludeCarryoverSite,
} from "./remote-readiness.js";
import { formatRemoteCarryover, runRemoteCarryover } from "./remote-carryover.js";

const USAGE = `Usage: graft remote add <name> <url> [--token-env ENV | --token TOKEN] [--profile <name> | --profiles <a,b>]
       graft remote list [--json]
       graft remote authorize <name> [--profiles <a,b>] [--profile <name>] [--clear-profile]
       graft remote remove <name>
       graft remote revoke <name> [--json]
       graft remote test <name> [--json]
       graft remote doctor <name> [--profile <name|clientId>] [--site <site> --account <account>] [--json]
       graft remote readiness <name> --site <site> --account <account> [--profile <name|clientId>] [--json]
       graft remote declare <name> --site <site> --account <account> --mode <mode> --profile <profile> [--json]
       graft remote carryover <name> --request <id> --site <site> --account <account> --profile <localProfile> [--target-profile <profile>] [--source-tab <tabId>] [--json]
       graft remote exclude <site> [--json]
       graft remote unexclude <site> [--json]
       graft remote exclusions [--json]

Remotes are named Graft daemons reached over a private network (for example Tailscale).
<url> is ws://host:port/core/v1 or wss://... . Tokens come from --token-env <ENV> at connect
time (preferred) or from the config file, which is kept mode 0600. Tokens are never printed.
remove forgets the local pairing only. revoke asks the remote daemon to revoke the device
credential server-side first (closing its in-flight remote connections and refusing the old
token on reconnect) and removes the local pairing only after that acknowledgement; an
unreachable daemon records a pending revocation that the next revoke clears.
Use a remote from any command with --host <name|url>, or pin a profile with
--browser <profile>@<remote>. Authorize the exact profiles the owner allows with
--profile/--profiles (or graft remote authorize): once a remote authorizes profiles, an
unauthorized or missing multi-profile choice fails closed and never falls back to another
profile. The daemon opts in with --listen-tailnet (or --listen-host
<tailnet-ip>), --remote-port, --remote-token and an optional read-only --remote-read-token.
It stays on its default 127.0.0.1-only listener unless you ask for the remote one; all-interface
binds are refused, and Tailscale Serve can front a loopback listener for HTTPS/WSS.

remote doctor checks one named remote end to end without printing its token: identity/token source,
route security and reachability, connected browser profile, extension/engine health, local storage
and config permissions, and warm input round-trip latency (p50/p95 against the 350 ms target).
With --site and --account it also reports truthful destination readiness. remote readiness checks
one explicit site/account scope and prints READY_REMOTE_PROFILE, READY_DELEGATED_AUTH,
NEEDS_ONE_TIME_REMOTE_SIGNIN, BLOCKED_OFFLINE_HOST or UNSUPPORTED_CARRYOVER with a next step.
It never copies cookies, tokens or browser storage and never switches profiles.

remote carryover runs scoped on-demand per-site session carryover for one explicitly approved
HumanRequest. The local source export resolves an open tab matching the site on --profile
automatically (or uses --source-tab <tabId> when given); the destination still requires the
exact approved waiting tab. Under carryoverPolicy=ask (default) the first run registers a proposal on the
destination /approvals page and fails closed until the human approves that exact carryover scope
there; rerun the same command to claim the single-use server-minted approval grant (allow skips
the human approval step but still enforces exclusions and isolation): the local daemon exports
only that site's cookies
and DOMStorage (plus its auth subdomains), sealed in an ephemeral AES-256-GCM envelope, and the
remote daemon imports it via CDP, reloads and truthfully observes the expected account. If the
site is DBSC-bound, rejects the carried cookies or asks for 2FA, it automatically falls back to
a live hand-off view and the receipt says so; no cookie/storage value is ever printed.

remote exclude/unexclude manage the explicit site-exclusion list (domains or *.domain patterns;
banks, payments and password managers stay protected even under carryoverPolicy=allow); excluded
sites fail closed for readiness and carryover. Exclusions live in the same 0600 policy file as
declarations.`;

type RemoteAction = (
  args: Args,
  first: string | undefined,
  second: string | undefined,
) => Promise<number>;

const REMOTE_ACTIONS: Record<string, RemoteAction> = {
  add: (args, first, second) => addAction(args, first, second),
  list: (args) => listAction(args),
  authorize: (args, first) => authorizeAction(args, first),
  remove: (args, first) => removeAction(args, first),
  revoke: (args, first) => revokeAction(args, first),
  test: (args, first) => testAction(args, first),
  doctor: (args, first) => doctorAction(args, first),
  readiness: (args, first) => readinessAction(args, first),
  declare: (args, first) => declareAction(args, first),
  carryover: (args, first) => carryoverAction(args, first),
  exclude: (args, first) => exclusionAction(args, first, "exclude"),
  unexclude: (args, first) => exclusionAction(args, first, "unexclude"),
  exclusions: (args) => exclusionsAction(args),
};

export async function remoteCommand(args: Args): Promise<number> {
  const [action, first, second] = args.positional;
  const handler = action ? REMOTE_ACTIONS[action] : undefined;
  if (!handler) throw new Error(USAGE);
  return handler(args, first, second);
}

function addInput(args: Args, name: string, url: string) {
  const tokenEnv = flag(args, "token-env");
  if (has(args, "token-env") && tokenEnv === undefined)
    throw new Error("--token-env needs an environment variable name.");
  const token = flag(args, "token");
  if (has(args, "token") && token === undefined) throw new Error("--token needs a token value.");
  const profile = profileFlag(args, "profile");
  const profiles = profilesFlag(args, "profiles");
  return {
    name,
    url,
    tokenEnv,
    token,
    ...(profile !== undefined ? { profile } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
  };
}

function addedSummary(entry: Awaited<ReturnType<typeof addRemote>>) {
  return {
    name: entry.name,
    url: entry.url,
    ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
    tokenSource: tokenSourceOf(entry),
    createdAt: entry.createdAt,
    ...(entry.profiles ? { profiles: entry.profiles } : {}),
    ...(entry.profile ? { profile: entry.profile } : {}),
  };
}

function addedLine(entry: Awaited<ReturnType<typeof addRemote>>): string {
  const source = entry.tokenEnv
    ? `environment variable ${entry.tokenEnv}`
    : entry.token
      ? "the 0600 config file"
      : "GRAFT_REMOTE_TOKEN at connect time";
  const scope = entry.profiles?.length
    ? ` Authorized profile(s): ${entry.profiles.join(", ")}${entry.profile ? ` (default ${entry.profile})` : ""}.`
    : "";
  return `Added remote ${entry.name} (${entry.url}). Token: ${source}.${scope}`;
}

async function addAction(
  args: Args,
  rawName: string | undefined,
  rawUrl: string | undefined,
): Promise<number> {
  if (!rawName || !rawUrl) throw new Error(USAGE);
  const entry = await addRemote(addInput(args, rawName, rawUrl));
  if (has(args, "json")) printJson(addedSummary(entry));
  else out(addedLine(entry));
  return 0;
}

function siteFlag(args: Args): string | undefined {
  const value = flag(args, "site");
  if (value) return value;
  if (!has(args, "site")) return undefined;
  const candidate = args.positional[2];
  return candidate && !candidate.startsWith("--") ? candidate : undefined;
}

function profileFlag(args: Args, name: string): string | undefined {
  const value = flag(args, name);
  if (has(args, name) && !value) throw new Error(`--${name} needs a profile name or client id.`);
  return value;
}

function profilesFlag(args: Args, name: string): string[] | undefined {
  if (!has(args, name)) return undefined;
  const value = flag(args, name);
  if (!value) throw new Error(`--${name} needs a comma-separated list of profiles.`);
  const profiles = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!profiles.length) throw new Error(`--${name} needs at least one profile.`);
  return profiles;
}

async function authorizeAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const profiles = profilesFlag(args, "profiles");
  const profile = profileFlag(args, "profile");
  const clearProfile = has(args, "clear-profile");
  const entry = await authorizeRemote(rawName, {
    ...(profiles !== undefined ? { profiles } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(clearProfile ? { clearProfile: true } : {}),
  });
  if (has(args, "json")) {
    printJson({
      name: entry.name,
      ...(entry.profiles ? { profiles: entry.profiles } : {}),
      ...(entry.profile ? { profile: entry.profile } : {}),
    });
    return 0;
  }
  const list = entry.profiles?.length ? entry.profiles.join(", ") : "(none)";
  out(
    `Remote ${entry.name} authorized profiles: ${list}${entry.profile ? `; default ${entry.profile}` : ""}.`,
  );
  return 0;
}

async function listAction(args: Args): Promise<number> {
  const remotes = await listRemotes();
  if (has(args, "json")) {
    printJson({ remotes });
    return 0;
  }
  if (!remotes.length) {
    out("No remotes. Add one: graft remote add <name> <url> [--token-env ENV]");
    return 0;
  }
  for (const remote of remotes) {
    const scope = remote.profiles?.length
      ? `\tprofiles=${remote.profiles.join(",")}${remote.profile ? ` default=${remote.profile}` : ""}`
      : "";
    const pending = remote.revocationPending ? "\trevocation=pending" : "";
    out(`${remote.name}\t${remote.url}\t${remote.tokenSource}${scope}${pending}`);
  }
  return 0;
}

async function removeAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const name = validateRemoteName(rawName);
  const removed = await removeRemote(name);
  if (has(args, "json")) {
    printJson({
      name,
      removed,
      localPairingRemoved: removed,
      remoteAccessRevoked: "not_verified",
      websiteSession: "not_checked",
    });
    return removed ? 0 : 1;
  }
  if (!removed) {
    out(`No remote named ${name}.`);
    return 1;
  }
  out(
    `Removed the local pairing for ${name}. This does not verify remote access revocation or sign out any website. To revoke the pairing on the remote daemon, use: graft remote revoke ${name}`,
  );
  return 0;
}

async function revokeAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const name = validateRemoteName(rawName);
  const outcome = await revokeRemote(name, { dataDir: dataDirectory(), env: process.env });
  if (has(args, "json")) {
    printJson(outcome);
    return outcome.acknowledged ? 0 : 1;
  }
  if (outcome.acknowledged) {
    out(
      `Revoked ${name} on the remote daemon (${outcome.connectionsClosed ?? 0} connection(s) closed) and removed the local pairing.` +
        (outcome.error ? ` ${outcome.error}` : ""),
    );
    return 0;
  }
  out(
    `Could not revoke ${name} yet: ${outcome.error}. A pending revocation was recorded (since ${outcome.pendingSince}); the local pairing was kept. Run graft remote revoke ${name} again when the remote daemon is reachable.`,
  );
  return 1;
}

async function testAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const name = validateRemoteName(rawName);
  let target: Awaited<ReturnType<typeof resolveHostTarget>> | undefined;
  let client: GraftClient | undefined;
  try {
    target = await resolveHostTarget(name);
    client = await GraftClient.connect({
      endpoint: target.endpoint,
      token: target.token,
      invite: target.invite,
    });
    const health = await client.health(5_000);
    return reportTestSuccess(args, name, target.endpoint, health);
  } catch (error) {
    return reportTestFailure(args, name, target?.endpoint, error, target?.token);
  } finally {
    client?.close();
  }
}

async function doctorAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const profile = flag(args, "profile");
  if (has(args, "profile") && profile === undefined)
    throw new Error("--profile needs a browser profile name or client id.");
  const site = siteFlag(args);
  const account = flag(args, "account");
  if ((has(args, "site") && !site) || (has(args, "account") && !account))
    throw new Error("--site needs a hostname and --account needs an account scope.");
  if ((site === undefined) !== (account === undefined))
    throw new Error("Readiness needs both --site <hostname> and --account <account>.");
  return runRemoteDoctor({
    name: rawName,
    ...(profile !== undefined ? { profile } : {}),
    ...(site !== undefined ? { site } : {}),
    ...(account !== undefined ? { account } : {}),
    json: has(args, "json"),
  });
}

async function readinessAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const site = siteFlag(args);
  const account = flag(args, "account");
  if (!site || !account)
    throw new Error(
      "Usage: graft remote readiness <name> --site <hostname> --account <account> [--profile <profile>] [--json]",
    );
  const profile = flag(args, "profile");
  if (has(args, "profile") && profile === undefined)
    throw new Error("--profile needs a browser profile name or client id.");
  const report = await assessRemoteReadiness({
    name: rawName,
    site,
    account,
    ...(profile !== undefined ? { profile } : {}),
  });
  process.stdout.write(formatRemoteReadiness(report, has(args, "json")));
  return report.ok ? 0 : 1;
}

async function declareAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const site = siteFlag(args);
  const account = flag(args, "account");
  const mode = flag(args, "mode");
  const profile = profileFlag(args, "profile");
  if (!site || !account || !mode || !profile)
    throw new Error(
      "Usage: graft remote declare <name> --site <hostname> --account <account> --mode remote-profile|delegated-auth|web-session|unsupported --profile <profile> [--json]",
    );
  const policy = await declareCarryoverPolicy({
    name: rawName,
    site,
    account,
    mode: mode as import("./remote-readiness.js").CarryoverMode,
    profile,
  });
  if (has(args, "json")) printJson(policy);
  else
    out(
      `Declared ${policy.mode} for ${policy.site} (${policy.account}) on ${policy.host}${policy.profile ? ` profile ${policy.profile}` : ""}.`,
    );
  return 0;
}

interface CarryoverFlags {
  requestId: string;
  site: string;
  account: string;
  profile: string;
  targetProfile?: string;
  sourceTabId?: number;
}

function optionalTabFlag(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`--${name} must be a non-negative tab id.`);
  return value;
}

function carryoverFlags(args: Args): CarryoverFlags {
  const requestId = flag(args, "request");
  const site = siteFlag(args);
  const account = flag(args, "account");
  const profile = profileFlag(args, "profile");
  const targetProfile = profileFlag(args, "target-profile");
  const sourceTabId = optionalTabFlag(args, "source-tab");
  if (!requestId || !site || !account || !profile)
    throw new Error(
      "Usage: graft remote carryover <name> --request <id> --site <hostname> --account <account> --profile <localProfile> [--target-profile <profile>] [--source-tab <tabId>] [--json]",
    );
  return {
    requestId,
    site,
    account,
    profile,
    ...(targetProfile ? { targetProfile } : {}),
    ...(sourceTabId !== undefined ? { sourceTabId } : {}),
  };
}

async function runCarryoverCommand(name: string, flags: CarryoverFlags) {
  const dataDir = dataDirectory();
  const target = await resolveHostTarget(name, { dataDir });
  const local = await GraftClient.connect({});
  let remote: GraftClient | undefined;
  try {
    remote = await GraftClient.connect({
      endpoint: target.endpoint,
      token: target.token,
      invite: true,
    });
    return await runRemoteCarryover({
      local,
      remote,
      remoteName: name,
      requestId: flags.requestId,
      site: flags.site,
      account: flags.account,
      profile: flags.profile,
      ...(flags.targetProfile ? { targetProfile: flags.targetProfile } : {}),
      ...(flags.sourceTabId !== undefined ? { sourceTabId: flags.sourceTabId } : {}),
      dataDir,
    });
  } finally {
    remote?.close();
    local.close();
  }
}

async function carryoverAction(args: Args, rawName: string | undefined): Promise<number> {
  const json = has(args, "json");
  try {
    if (!rawName) throw new Error(USAGE);
    const name = validateRemoteName(rawName);
    const receipt = await runCarryoverCommand(name, carryoverFlags(args));
    if (json) printJson(receipt);
    else process.stdout.write(formatRemoteCarryover(receipt));
    return receipt.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) printJson({ ok: false, error: message });
    else process.stderr.write(`graft remote carryover: ${message}\n`);
    return 1;
  }
}

async function exclusionAction(
  args: Args,
  rawSite: string | undefined,
  action: "exclude" | "unexclude",
): Promise<number> {
  if (!rawSite) throw new Error(`Usage: graft remote ${action} <site> [--json]`);
  const sites =
    action === "exclude"
      ? await excludeCarryoverSite(rawSite)
      : await unexcludeCarryoverSite(rawSite);
  if (has(args, "json")) printJson({ excludedSites: sites });
  else if (sites.length) out(`Excluded sites: ${sites.join(", ")}`);
  else out("No sites are excluded from carryover.");
  return 0;
}

async function exclusionsAction(args: Args): Promise<number> {
  const sites = await readCarryoverExclusions();
  if (has(args, "json")) printJson({ excludedSites: sites });
  else if (sites.length) out(`Excluded sites: ${sites.join(", ")}`);
  else out("No sites are excluded from carryover.");
  return 0;
}

function reportTestSuccess(
  args: Args,
  name: string,
  endpoint: string,
  health: Record<string, unknown>,
): number {
  const ok = health.kind === "core.health.result";
  if (has(args, "json")) {
    printJson({ ok, name, url: endpoint, health });
    return ok ? 0 : 1;
  }
  if (!ok) {
    out(`fail ${name} (${endpoint}): unexpected reply from the daemon.`);
    return 1;
  }
  const extension = health.extension === true ? "extension connected" : "extension not connected";
  out(`ok ${name} (${endpoint}): daemon reachable, ${extension}.`);
  return 0;
}

function reportTestFailure(
  args: Args,
  name: string,
  endpoint: string | undefined,
  error: unknown,
  secret: string | undefined,
): number {
  const message = redactSecrets(error instanceof Error ? error.message : String(error), [secret]);
  if (has(args, "json")) {
    printJson({ ok: false, name, ...(endpoint ? { url: endpoint } : {}), error: message });
  } else {
    out(`fail ${name}${endpoint ? ` (${endpoint})` : ""}: ${message}`);
  }
  return 1;
}

export function remoteCommands(): Command[] {
  return [
    {
      name: "remote",
      group: "Connect",
      summary: "manage named remote Graft daemons and test their token auth",
      help: USAGE,
      run: (args) => remoteCommand(args),
    },
  ];
}
