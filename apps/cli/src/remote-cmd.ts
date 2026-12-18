import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { GraftClient } from "./client.js";
import {
  addRemote,
  authorizeRemote,
  listRemotes,
  redactSecrets,
  removeRemote,
  resolveHostTarget,
  tokenSourceOf,
  validateRemoteName,
} from "./remotes.js";
import { runRemoteDoctor } from "./remote-doctor.js";
import {
  assessRemoteReadiness,
  declareCarryoverPolicy,
  formatRemoteReadiness,
} from "./remote-readiness.js";

const USAGE = `Usage: graft remote add <name> <url> [--token-env ENV | --token TOKEN] [--profile <name> | --profiles <a,b>]
       graft remote list [--json]
       graft remote authorize <name> [--profiles <a,b>] [--profile <name>] [--clear-profile]
       graft remote remove <name>
       graft remote test <name> [--json]
       graft remote doctor <name> [--profile <name|clientId>] [--site <site> --account <account>] [--json]
       graft remote readiness <name> --site <site> --account <account> [--profile <name|clientId>] [--json]
       graft remote declare <name> --site <site> --account <account> --mode <mode> --profile <profile> [--json]

Remotes are named Graft daemons reached over a private network (for example Tailscale).
<url> is ws://host:port/core/v1 or wss://... . Tokens come from --token-env <ENV> at connect
time (preferred) or from the config file, which is kept mode 0600. Tokens are never printed.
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
It never copies cookies, tokens or browser storage and never switches profiles.`;

export async function remoteCommand(args: Args): Promise<number> {
  const [action, first, second] = args.positional;
  if (action === "add") return addAction(args, first, second);
  if (action === "list") return listAction(args);
  if (action === "authorize") return authorizeAction(args, first);
  if (action === "remove") return removeAction(args, first);
  if (action === "test") return testAction(args, first);
  if (action === "doctor") return doctorAction(args, first);
  if (action === "readiness") return readinessAction(args, first);
  if (action === "declare") return declareAction(args, first);
  throw new Error(USAGE);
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
    out(`${remote.name}\t${remote.url}\t${remote.tokenSource}${scope}`);
  }
  return 0;
}

async function removeAction(args: Args, rawName: string | undefined): Promise<number> {
  if (!rawName) throw new Error(USAGE);
  const name = validateRemoteName(rawName);
  const removed = await removeRemote(name);
  if (has(args, "json")) {
    printJson({ name, removed });
    return removed ? 0 : 1;
  }
  if (!removed) {
    out(`No remote named ${name}.`);
    return 1;
  }
  out(`Removed remote ${name}.`);
  return 0;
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
