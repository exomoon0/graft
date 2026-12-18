import { flag, has, list, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  LOCAL_READ_OPERATIONS,
  grantLocalRead,
  grantMappedRead,
  isLocalReadOperation,
  isMappedReadGrant,
  loadAllUserGrants,
  resolveGrantUser,
  revokeLocalReadGrant,
  revokeMappedReadGrant,
  type AnyUserGrant,
  type ParamBound,
  type ParamBounds,
} from "@graft/location";
import { dataDirectory } from "./client.js";
import { assertReadOperation } from "./mapped-call.js";

// `graft permissions grant|list|revoke`: who may read what, locally. Grants are per named
// caller (--user, defaulting to GRAFT_GRANT_USER/GRAFT_USER or "local"), per single read
// operation, with optional expiry and result cap. They persist in the data directory
// (user-grants.json, mode 600) and are re-read on every check, so a revoke lands immediately
// and survives restarts. No daemon is needed: the store lives in @graft/location, shared by
// every process that enforces it (currently the `graft mcp --tools data` surface, alias --memory, plus the
// restricted `graft mcp --mapped-read` surface for mapped operations).
//
// Mapped-read grants (`grant mapped --site <host> --op <operation>`) name one exact host and
// one mapped operation, are verified to be real read operations at grant time, and carry
// bounded parameters (`--param-keys`, `--param-max`). Only reads can be granted or run under
// them, at grant time and again at run time on the restricted surface.

const USAGE = `Usage: graft permissions grant <${LOCAL_READ_OPERATIONS.join("|")}> [--user <name>] [--ttl-seconds <n>] [--max-results <n>] [--json]
       graft permissions grant mapped --site <host> --op <operation>[,<operation>] --user <name> [--param-keys <a,b>] [--param-max <spec,...>] [--param-max-string <n>] [--param-max-array <n>] [--ttl-seconds <n>] [--max-results <n>] [--json]
       graft permissions list [--user <name>] [--json]
       graft permissions revoke <operation> --user <name> [--json] | revoke mapped --site <host> --op <operation> --user <name> | revoke --id <grantId>`;

function grantUser(args: Args): string {
  return flag(args, "user") ?? resolveGrantUser();
}

function grantLine(grant: AnyUserGrant): string {
  const expiry = grant.expiresAt ?? "never";
  const cap = grant.maxResults === undefined ? "-" : String(grant.maxResults);
  if (isMappedReadGrant(grant)) {
    const keys = grant.paramBounds.allowedKeys.join(",") || "-";
    return `${grant.id}\t${grant.user}\tmapped:${grant.site}#${grant.operation}\tcreated ${grant.createdAt}\texpires ${expiry}\tmax-results ${cap}\tparams ${keys}`;
  }
  return `${grant.id}\t${grant.user}\t${grant.operation}\tcreated ${grant.createdAt}\texpires ${expiry}\tmax-results ${cap}`;
}

function parseCount(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`--${name} takes a whole number (got "${raw}").`);
  return value;
}

function paramNumber(spec: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value))
    throw new Error(`--param-max "${spec}" needs numbers (got "${raw}").`);
  return value;
}

function singleBoundNumber(spec: string, rest: string[], label: string): number | undefined {
  if (rest.length > 1) throw new Error(`--param-max "${spec}": ${label} takes one bound.`);
  return rest[0] !== undefined ? paramNumber(spec, rest[0]) : undefined;
}

function numberBoundFrom(spec: string, rest: string[]): ParamBound {
  if (rest.length > 2) throw new Error(`--param-max "${spec}": number takes min:max.`);
  const bound: ParamBound = { type: "number" };
  if (rest.length === 2) bound.min = paramNumber(spec, rest[0] as string);
  if (rest.length >= 1) bound.max = paramNumber(spec, rest[rest.length - 1] as string);
  return bound;
}

function boundFromSpec(spec: string): { key: string; bound: ParamBound } {
  const [key, type, ...rest] = spec.split(":");
  if (!key || !type) throw new Error(`--param-max "${spec}" needs key:type[:bounds].`);
  if (type === "string") {
    const bound: ParamBound = { type };
    const maxLength = singleBoundNumber(spec, rest, "string");
    if (maxLength !== undefined) bound.maxLength = maxLength;
    return { key, bound };
  }
  if (type === "array") {
    const bound: ParamBound = { type };
    const maxItems = singleBoundNumber(spec, rest, "array");
    if (maxItems !== undefined) bound.maxItems = maxItems;
    return { key, bound };
  }
  if (type === "number") return { key, bound: numberBoundFrom(spec, rest) };
  if (type === "boolean") {
    if (rest.length) throw new Error(`--param-max "${spec}": boolean takes no bounds.`);
    return { key, bound: { type } };
  }
  throw new Error(`--param-max "${spec}": type must be string, number, boolean or array.`);
}

/** `--param-max orderId:string:64,limit:number:1:100,tags:array:10` → per-key bounds. */
function paramBoundsFrom(args: Args): ParamBounds {
  const params: Record<string, ParamBound> = {};
  const keys: string[] = [];
  for (const spec of list(args, "param-max")) {
    const { key, bound } = boundFromSpec(spec);
    if (!keys.includes(key)) keys.push(key);
    params[key] = bound;
  }
  const allowedKeys = [
    ...new Set([...list(args, "param-keys"), ...list(args, "param-key"), ...keys]),
  ];
  const maxStringLength = parseCount(args, "param-max-string");
  const maxArrayItems = parseCount(args, "param-max-array");
  return {
    allowedKeys,
    ...(Object.keys(params).length ? { params } : {}),
    ...(maxStringLength !== undefined ? { maxStringLength } : {}),
    ...(maxArrayItems !== undefined ? { maxArrayItems } : {}),
  };
}

function ttlSecondsOf(args: Args): number | undefined {
  return (
    parseCount(args, "ttl-seconds") ?? parseCount(args, "expires-in") ?? parseCount(args, "ttl")
  );
}

async function grantLocalFrom(args: Args): Promise<number> {
  const operation = args.positional[1];
  if (!operation || !isLocalReadOperation(operation)) throw new Error(USAGE);
  const ttlSeconds = ttlSecondsOf(args);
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

function mappedSiteOf(args: Args): string | undefined {
  return flag(args, "site") ?? args.positional[2];
}

function mappedOpsOf(args: Args): string[] {
  const opRaw =
    flag(args, "op") ??
    flag(args, "operation") ??
    (flag(args, "site") ? args.positional[2] : args.positional[3]);
  return (opRaw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function grantEachMapped(args: Args, site: string, operations: string[]): Promise<unknown[]> {
  const effect = flag(args, "effect") ?? "read";
  if (effect !== "read")
    throw new Error(
      `--effect takes only "read" for a mapped-read grant (got "${effect}"): writes and irreversible operations cannot be granted.`,
    );
  // Grant time: the operation must exist on the mapped site and really be a read there.
  for (const operation of operations) await assertReadOperation(site, operation);
  const ttlSeconds = ttlSecondsOf(args);
  const maxResults = parseCount(args, "max-results");
  const paramBounds = paramBoundsFrom(args);
  const grants = [];
  for (const operation of operations) {
    grants.push(
      await grantMappedRead(
        {
          user: grantUser(args),
          site,
          operation,
          effect,
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          ...(maxResults !== undefined ? { maxResults } : {}),
          paramBounds,
        },
        dataDirectory(),
      ),
    );
  }
  return grants;
}

async function grantMappedFrom(args: Args): Promise<number> {
  const site = mappedSiteOf(args);
  const operations = mappedOpsOf(args);
  if (!site || !operations.length) throw new Error(USAGE);
  const grants = await grantEachMapped(args, site, operations);
  if (has(args, "json"))
    process.stdout.write(`${JSON.stringify(grants.length === 1 ? grants[0] : grants)}\n`);
  else for (const grant of grants) process.stdout.write(`${grantLine(grant as AnyUserGrant)}\n`);
  return 0;
}

async function grantFrom(args: Args): Promise<number> {
  if (
    args.positional[1] === "mapped" ||
    flag(args, "site") !== undefined ||
    flag(args, "op") !== undefined ||
    flag(args, "operation") !== undefined
  )
    return grantMappedFrom(args);
  return grantLocalFrom(args);
}

async function listFrom(args: Args): Promise<number> {
  const user = flag(args, "user");
  const grants = (await loadAllUserGrants(dataDirectory())).filter(
    (grant) => user === undefined || grant.user === user,
  );
  if (has(args, "json")) process.stdout.write(`${JSON.stringify(grants, null, 2)}\n`);
  else if (!grants.length) process.stdout.write("No grants.\n");
  else for (const grant of grants) process.stdout.write(`${grantLine(grant)}\n`);
  return 0;
}

async function revokeById(id: string): Promise<boolean> {
  return (
    (await revokeMappedReadGrant({ id }, dataDirectory())) ||
    (await revokeLocalReadGrant({ id }, dataDirectory()))
  );
}

async function revokeMappedFrom(args: Args): Promise<{ removed: boolean; what: string }> {
  const site = mappedSiteOf(args);
  const op = mappedOpsOf(args)[0];
  if (!site || !op) throw new Error(USAGE);
  const removed = await revokeMappedReadGrant(
    { user: grantUser(args), site, operation: op },
    dataDirectory(),
  );
  return { removed, what: `${op} on ${site} for ${grantUser(args)}` };
}

async function revokeFrom(args: Args): Promise<number> {
  const id = flag(args, "id");
  const operation = args.positional[1];
  let removed: boolean;
  let what: string;
  if (id) {
    removed = await revokeById(id);
    what = id;
  } else if (operation === "mapped") {
    ({ removed, what } = await revokeMappedFrom(args));
  } else if (operation && isLocalReadOperation(operation)) {
    removed = await revokeLocalReadGrant({ user: grantUser(args), operation }, dataDirectory());
    what = `${operation} for ${grantUser(args)}`;
  } else {
    throw new Error(USAGE);
  }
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
    summary:
      "grant, list or revoke a named caller's right to one local read or one mapped read operation",
    help: `Usage: graft permissions grant <operation> [--user <name>] [--ttl-seconds <n>] [--max-results <n>] [--json]
       graft permissions grant mapped --site <host> --op <operation>[,<operation>] --user <name> [--param-keys <a,b>] [--param-max <spec,...>] [--param-max-string <n>] [--param-max-array <n>] [--ttl-seconds <n>] [--json]
       graft permissions list [--user <name>] [--json]
       graft permissions revoke <operation> --user <name> | revoke mapped --site <host> --op <operation> --user <name> | revoke --id <grantId>

Local operations: tabs.list, history.search, history.top, bookmarks.search, downloads.list,
topSites.list, savedSites.list. A local grant covers exactly one operation for exactly one
named local caller (--user; default GRAFT_GRANT_USER/GRAFT_USER, else "local").

Mapped-read grants name one exact host and one (or several, comma-separated) mapped
operation(s) for that caller, verified at grant time to exist and be reads -- writes and
irreversible operations are refused. --param-keys lists the only parameter keys a call may
carry; --param-max bounds them per key (orderId:string:64, limit:number:1:100, tags:array:10),
--param-max-string / --param-max-array cap them grant-wide. Extra or out-of-bounds parameters
are refused at run time on the restricted surface (graft mcp --mapped-read, --tools mapped),
which lists only the granted operations for the server's trusted principal
(GRAFT_GRANT_PRINCIPAL, grant-principal.json beside the store, or GRAFT_GRANT_USER) and no
general browser tool.

Without a grant the read is refused with a PERMISSION_NEEDED hint naming this command.
--ttl-seconds expires the grant (0/absent: never); --max-results caps results per call.
Re-granting the same user+operation (or user+site+operation) replaces the old grant. Revoking
deletes it at once, in every running process, and the deletion persists across restarts
(<GRAFT_DATA_DIR>/user-grants.json in the data directory, mode 600).

Enforced by graft mcp --tools data (alias --memory: memory_lookup sources, memory_top, memory_saved_sites) and by
graft mcp --mapped-read (mapped read operations only). Chrome's own optional permissions still
apply on top for local reads: this grant says Graft's caller may ask, Chrome decides.`,
    run: (args) => runPermissions(args),
  };
}
