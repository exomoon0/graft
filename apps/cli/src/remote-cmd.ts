import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { GraftClient } from "./client.js";
import {
  addRemote,
  listRemotes,
  redactSecrets,
  removeRemote,
  resolveHostTarget,
  tokenSourceOf,
  validateRemoteName,
} from "./remotes.js";
import { runRemoteDoctor } from "./remote-doctor.js";

const USAGE = `Usage: graft remote add <name> <url> [--token-env ENV | --token TOKEN]
       graft remote list [--json]
       graft remote remove <name>
       graft remote test <name> [--json]
       graft remote doctor <name> [--profile <name|clientId>] [--json]

Remotes are named Graft daemons reached over a private network (for example Tailscale).
<url> is ws://host:port/core/v1 or wss://... . Tokens come from --token-env <ENV> at connect
time (preferred) or from the config file, which is kept mode 0600. Tokens are never printed.
Use a remote from any command with --host <name|url>, or pin a profile with
--browser <profile>@<remote>. The daemon opts in with --listen-tailnet (or --listen-host
<tailnet-ip>), --remote-port, --remote-token and an optional read-only --remote-read-token.
It stays on its default 127.0.0.1-only listener unless you ask for the remote one; all-interface
binds are refused, and Tailscale Serve can front a loopback listener for HTTPS/WSS.

remote doctor checks one named remote end to end without printing its token: identity/token source,
route security and reachability, connected browser profile, extension/engine health, local storage
and config permissions, and warm input round-trip latency (p50/p95 against the 350 ms target).`;

export async function remoteCommand(args: Args): Promise<number> {
  const [action, first, second] = args.positional;
  if (action === "add") return addAction(args, first, second);
  if (action === "list") return listAction(args);
  if (action === "remove") return removeAction(args, first);
  if (action === "test") return testAction(args, first);
  if (action === "doctor") return doctorAction(args, first);
  throw new Error(USAGE);
}

async function addAction(
  args: Args,
  rawName: string | undefined,
  rawUrl: string | undefined,
): Promise<number> {
  if (!rawName || !rawUrl) throw new Error(USAGE);
  const tokenEnv = flag(args, "token-env");
  if (has(args, "token-env") && tokenEnv === undefined)
    throw new Error("--token-env needs an environment variable name.");
  const token = flag(args, "token");
  if (has(args, "token") && token === undefined) throw new Error("--token needs a token value.");
  const entry = await addRemote({ name: rawName, url: rawUrl, tokenEnv, token });
  const summary = {
    name: entry.name,
    url: entry.url,
    ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
    tokenSource: tokenSourceOf(entry),
    createdAt: entry.createdAt,
  };
  if (has(args, "json")) printJson(summary);
  else {
    const source = entry.tokenEnv
      ? `environment variable ${entry.tokenEnv}`
      : entry.token
        ? "the 0600 config file"
        : "GRAFT_REMOTE_TOKEN at connect time";
    out(`Added remote ${entry.name} (${entry.url}). Token: ${source}.`);
  }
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
  for (const remote of remotes) out(`${remote.name}\t${remote.url}\t${remote.tokenSource}`);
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
  return runRemoteDoctor({
    name: rawName,
    ...(profile !== undefined ? { profile } : {}),
    json: has(args, "json"),
  });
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
      group: "Graft",
      summary: "manage named remote Graft daemons and test their token auth",
      help: USAGE,
      run: (args) => remoteCommand(args),
    },
  ];
}
