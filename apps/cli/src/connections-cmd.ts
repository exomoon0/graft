// `graft connections`: list, check (read-only probe), open the loopback Connections page,
// or revoke principal access. Never displays passwords, raw cookies, bearer tokens, or secrets.
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { assertNoConnectionSecrets, type ConnectionEntry } from "@graft/protocol";
import { dataDirectory } from "./client.js";
import { notRunning, readConnection } from "./loopback-connections.js";
import { probeConnection, queryConnections, revokeConnectionGrant } from "./connections-query.js";

export const CONNECTIONS_HELP = `Usage: graft connections [list] [--site <host|origin>] [--profile <name>] [--principal <name>] [--json]
       graft connections check --site <host|origin> [--profile <name>] [--account <user>] [--principal <name>] [--json]
       graft connections revoke --id <grantId> [--json]
       graft connections revoke --site <host> --principal <name> [--op <operation>] [--json]
       graft connections open

list     show connected sites/profiles, permitted account, verification state/time, operations,
         patches, watchers, and principals with effective access (never secrets/passwords/cookies)
check    read-only probe verifying explicit permission, profile/origin isolation, and
         confirmed vs stale vs unknown vs signed_out state (exit 0 only when confirmed)
revoke   remove effective read access immediately
open     print the loopback Connections page URL`;

export interface ConnectionsCliDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  dataDir?: string | undefined;
  now?: number | undefined;
}

function formatEntry(entry: ConnectionEntry): string {
  const ops = entry.operations.map((op) => op.id).join(",") || "-";
  const patches = entry.patches.map((p) => p.slug).join(",") || "-";
  const principals = entry.principals.join(",") || "-";
  const account = entry.account ?? "(unverified)";
  const verified = entry.verifiedAt ?? "never";
  return [
    entry.origin,
    `profile=${entry.profile}`,
    `state=${entry.state}`,
    `account=${account}`,
    `verified=${verified}`,
    `ops=${ops}`,
    `patches=${patches}`,
    `principals=${principals}`,
  ].join("\t");
}

function parseMaxAgeMs(args: Args): number | undefined {
  const raw = flag(args, "max-age-seconds");
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`--max-age-seconds must be a positive number (got "${raw}").`);
  }
  return Math.round(seconds * 1000);
}

async function handleOpen(deps: ConnectionsCliDeps): Promise<number> {
  const conn = await readConnection("connections");
  if (!conn) {
    deps.stderr(`${notRunning("connections")}\n`);
    return 1;
  }
  deps.stdout(`${conn.url}\n`);
  return 0;
}

async function handleList(args: Args, deps: ConnectionsCliDeps, dir: string): Promise<number> {
  const snapshot = await queryConnections({
    dataDir: dir,
    site: flag(args, "site"),
    profile: flag(args, "profile"),
    scopedPrincipal: flag(args, "principal"),
    staleAfterMs: parseMaxAgeMs(args),
    now: deps.now,
  });
  assertNoConnectionSecrets(snapshot, "graft connections list");
  if (has(args, "json")) deps.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
  else if (!snapshot.connections.length) deps.stdout("No connections.\n");
  else deps.stdout(`${snapshot.connections.map(formatEntry).join("\n")}\n`);
  return 0;
}

async function handleCheck(args: Args, deps: ConnectionsCliDeps, dir: string): Promise<number> {
  const site = flag(args, "site") ?? args.positional[1];
  if (!site) {
    deps.stderr(`${CONNECTIONS_HELP}\n`);
    return 2;
  }
  const result = await probeConnection({
    dataDir: dir,
    site,
    profile: flag(args, "profile"),
    expectedAccount: flag(args, "account"),
    scopedPrincipal: flag(args, "principal"),
    staleAfterMs: parseMaxAgeMs(args),
    now: deps.now,
  });
  assertNoConnectionSecrets(result, "graft connections check");
  if (has(args, "json")) deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else {
    deps.stdout(
      `${result.state.toUpperCase()}  ${result.origin} (${result.profile})  ${result.reason}\n`,
    );
  }
  return result.ok ? 0 : 1;
}

async function handleRevoke(args: Args, deps: ConnectionsCliDeps, dir: string): Promise<number> {
  const grantId = flag(args, "id");
  const site = flag(args, "site");
  const principal = flag(args, "principal") ?? flag(args, "user");
  const operation = flag(args, "op") ?? flag(args, "operation");
  if (!grantId && (!site || !principal)) {
    deps.stderr(`${CONNECTIONS_HELP}\n`);
    return 2;
  }
  const revoked = grantId
    ? await revokeConnectionGrant(dir, { grantId })
    : await revokeConnectionGrant(dir, {
        principal: principal ?? "",
        site: site ?? "",
        operation,
      });
  if (has(args, "json")) deps.stdout(`${JSON.stringify({ ok: revoked > 0, revoked })}\n`);
  else {
    deps.stdout(
      revoked > 0
        ? `Revoked ${revoked} grant(s). Access stops immediately.\n`
        : "No matching grant found.\n",
    );
  }
  return revoked > 0 ? 0 : 1;
}

export async function runConnectionsCli(args: Args, deps: ConnectionsCliDeps): Promise<number> {
  const action = args.positional[0] ?? "list";
  const dir = deps.dataDir ?? dataDirectory();
  try {
    if (action === "open") return await handleOpen(deps);
    if (action === "list") return await handleList(args, deps, dir);
    if (action === "check") return await handleCheck(args, deps, dir);
    if (action === "revoke") return await handleRevoke(args, deps, dir);
    deps.stderr(`${CONNECTIONS_HELP}\n`);
    return 2;
  } catch (error) {
    deps.stderr(`graft connections: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export function connectionsCommand(): Command {
  return {
    name: "connections",
    group: "Graft",
    summary: "inspect verified site/profile connections, check access, open page, or revoke grants",
    help: CONNECTIONS_HELP,
    run: (args) =>
      runConnectionsCli(args, {
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
      }),
  };
}
