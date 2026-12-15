import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  LOCAL_READ_OPERATIONS,
  grantLocalRead,
  isLocalReadOperation,
  loadUserGrants,
  resolveGrantUser,
  revokeLocalReadGrant,
  userGrantsPath,
  type UserGrant,
} from "@graft/location";
import { dataDirectory } from "./client.js";

// `graft permissions grant|list|revoke`: who may read what, locally. Grants are per named
// caller (--user, defaulting to GRAFT_GRANT_USER/GRAFT_USER or "local"), per single read
// operation, with optional expiry and result cap. They persist in the data directory
// (user-grants.json, mode 600) and are re-read on every check, so a revoke lands immediately
// and survives restarts. No daemon is needed: the store lives in @graft/location, shared by
// every process that enforces it (currently the `graft mcp --memory` surface).

const USAGE = `Usage: graft permissions grant <${LOCAL_READ_OPERATIONS.join("|")}> [--user <name>] [--ttl-seconds <n>] [--max-results <n>] [--json]
       graft permissions list [--user <name>] [--json]
       graft permissions revoke <operation> --user <name> [--json] | revoke --id <grantId>`;

function grantUser(args: Args): string {
  return flag(args, "user") ?? resolveGrantUser();
}

function grantLine(grant: UserGrant): string {
  const expiry = grant.expiresAt ?? "never";
  const cap = grant.maxResults === undefined ? "-" : String(grant.maxResults);
  return `${grant.id}\t${grant.user}\t${grant.operation}\tcreated ${grant.createdAt}\texpires ${expiry}\tmax-results ${cap}`;
}

function parseCount(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`--${name} takes a whole number (got "${raw}").`);
  return value;
}

async function grantFrom(args: Args): Promise<number> {
  const operation = args.positional[1];
  if (!operation || !isLocalReadOperation(operation)) throw new Error(USAGE);
  const ttlSeconds =
    parseCount(args, "ttl-seconds") ?? parseCount(args, "expires-in") ?? parseCount(args, "ttl");
  const maxResults = parseCount(args, "max-results");
  const grant = await grantLocalRead(
    {
      user: grantUser(args),
      operation,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(maxResults !== undefined ? { maxResults } : {}),
    },
    dataDirectory(),
  );
  process.stdout.write(`${has(args, "json") ? JSON.stringify(grant) : grantLine(grant)}\n`);
  return 0;
}

async function listFrom(args: Args): Promise<number> {
  const user = flag(args, "user");
  const grants = (await loadUserGrants(dataDirectory())).filter(
    (grant) => user === undefined || grant.user === user,
  );
  if (has(args, "json")) process.stdout.write(`${JSON.stringify(grants, null, 2)}\n`);
  else if (!grants.length) process.stdout.write("No grants.\n");
  else for (const grant of grants) process.stdout.write(`${grantLine(grant)}\n`);
  return 0;
}

async function revokeFrom(args: Args): Promise<number> {
  const id = flag(args, "id");
  const operation = args.positional[1];
  const removed = id
    ? await revokeLocalReadGrant({ id }, dataDirectory())
    : operation && isLocalReadOperation(operation)
      ? await revokeLocalReadGrant({ user: grantUser(args), operation }, dataDirectory())
      : null;
  if (removed === null) throw new Error(USAGE);
  const what = id ?? `${operation} for ${grantUser(args)}`;
  process.stdout.write(
    removed ? `Revoked ${what}. It stops working at once.\n` : `No grant for ${what}.\n`,
  );
  return removed ? 0 : 1;
}

async function runPermissions(args: Args): Promise<number> {
  const action = args.positional[0];
  if (action === "grant") return grantFrom(args);
  if (action === "list") return listFrom(args);
  if (action === "revoke") return revokeFrom(args);
  throw new Error(USAGE);
}

export function permissionsCommand(): Command {
  return {
    name: "permissions",
    group: "Graft",
    summary: "grant, list or revoke a named caller's right to one local read (history, bookmarks…)",
    help: `Usage: graft permissions grant <operation> [--user <name>] [--ttl-seconds <n>] [--max-results <n>] [--json]
       graft permissions list [--user <name>] [--json]
       graft permissions revoke <operation> --user <name> | revoke --id <grantId>

Operations: ${LOCAL_READ_OPERATIONS.join(", ")}. A grant covers exactly one operation for
exactly one named local caller (--user; default GRAFT_GRANT_USER/GRAFT_USER, else "local"):
granting history.search does not enable history.top, bookmarks, downloads or tabs, and a grant
for one user never covers another. Without a grant the read is refused with a PERMISSION_NEEDED
hint naming this command. --ttl-seconds expires the grant (0/absent: never); --max-results caps
results per call. Re-granting the same user+operation replaces the old grant. Revoking deletes
it at once, in every running process, and the deletion persists across restarts
(${userGrantsPath()} in the data directory, mode 600).

Enforced today by graft mcp --memory (memory_lookup sources, memory_top, memory_saved_sites).
Chrome's own optional permissions (history, bookmarks, …) still apply on top: this grant says
Graft's caller may ask, Chrome decides whether the browser answers.`,
    run: (args) => runPermissions(args),
  };
}
