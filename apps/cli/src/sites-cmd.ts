import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson, printRows } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  deleteShape,
  getShape,
  listShapes,
  listSites,
  saveShape,
  validateShapeFields,
  type ShapeFields,
} from "@browserkit/tools/site-to-api";
import type { DaemonHost } from "./host.js";

// `graft sites`: mapped sites, without the clutter. Zero-operation entries and ephemeral
// loopback/private-address hosts (a dev server on 127.0.0.1 or a LAN address) are hidden
// by default — they are almost never the site a reader is looking for — and `--all`
// shows everything. Filter logic is pure and unit-tested; listing is the registry's.

export interface SiteEntry {
  site: string;
  operations: number;
  updated: string;
  [key: string]: unknown;
}

function hostOf(site: string): string {
  const bare = site.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? "";
  const bracketed = /^\[([^\]]+)\]/.exec(bare)?.[1];
  if (bracketed) return bracketed.toLowerCase();
  // An unbracketed host with several colons is an IPv6 literal (no port to strip);
  // a single colon joins host and port.
  const host = bare.split(":").length > 2 ? bare : bare.replace(/:\d+$/, "");
  return host.toLowerCase();
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) return false;
  const [a, b] = parts.map(Number) as [number, number, number, number];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  return a === 172 && b >= 16 && b <= 31;
}

/** Loopback and private-network hosts: 127.0.0.1*, localhost, ::1, 192.168.*, 10.*, 172.16-31.*. */
export function isEphemeralSite(site: string): boolean {
  const host = hostOf(site);
  if (host === "localhost" || host === "::1" || host.endsWith(".localhost")) return true;
  return isPrivateIpv4(host);
}

/**
 * One row per site, keeping the entry with the most operations (ties: the newest update).
 * The registry can list a site twice after a remap; showing it twice is clutter either way.
 */
export function dedupeSites<T extends { site: string; operations: number; updated?: string }>(
  entries: T[],
): T[] {
  const best = new Map<string, T>();
  for (const entry of entries) {
    const kept = best.get(entry.site);
    if (
      !kept ||
      entry.operations > kept.operations ||
      (entry.operations === kept.operations &&
        String(entry.updated ?? "") > String(kept.updated ?? ""))
    )
      best.set(entry.site, entry);
  }
  return entries.filter((entry) => best.get(entry.site) === entry);
}

/** The sites `graft sites` shows: with operations and a public host, unless `all`. */
export function visibleSites<T extends { site: string; operations: number }>(
  entries: T[],
  all: boolean,
): T[] {
  const deduped = dedupeSites(entries);
  if (all) return deduped;
  return deduped.filter((entry) => entry.operations > 0 && !isEphemeralSite(entry.site));
}

async function runSites(host: DaemonHost | undefined, args: Args): Promise<number> {
  if (args.positional[0] === "shape") return runShapes(args);
  const all = has(args, "all");
  let entries: SiteEntry[];
  if (host?.hasRemoteTarget()) {
    const reply = await (await host.connect()).sites();
    if (reply.ok !== true)
      throw new Error(String(reply.error ?? `sites on ${host.remoteLabel ?? "remote"} failed`));
    entries = (Array.isArray(reply.sites) ? reply.sites : []) as SiteEntry[];
  } else {
    entries = await listSites();
  }
  const sites = visibleSites(entries, all);
  if (has(args, "json")) printJson(sites);
  else
    printRows(
      sites.map((site) => [site.site, `${site.operations} operations`, site.updated.slice(0, 10)]),
    );
  return 0;
}

const SHAPE_USAGE = `Usage: graft sites shape set <site> <op> <name> --fields <fields> [--json]
       graft sites shape get <site> <op> <name> [--json]
       graft sites shape list <site> <op> [--json]
       graft sites shape delete <site> <op> <name> [--json]

A shape is a saved output projection for one mapped site operation, kept in the site's
shapes.json (survives restarts, atomic writes; only paths are stored, never values or
credentials). Fields are a JSON mapping {"output":"source.path", ...} (nested objects produce
nested output), or a comma list of paths (out=path renames; otherwise the path is the output
key). Dot paths and bracket keys work, with * mapping every item of an array or object value in
order; every output key is always present and a missing path or non-JSON value is null. An
unknown shape on a call fails closed and lists the available names. Apply a shape with
\`graft call <site> <op> --shape <name>\`, MCP mapped tools, code-mode
\`siteMapper.call(site, op, params, {shape:name})\`, or \`await site.shape.get(...)\`.`;

function unwrapShapeFieldsFile(parsed: unknown): unknown {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).length === 2 && record.version === 1 && "fields" in record)
      return record.fields;
  }
  return parsed;
}

function jsonShapeFields(text: string): ShapeFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("--fields JSON is not valid JSON");
  }
  return validateShapeFields(unwrapShapeFieldsFile(parsed));
}

function pathListShapeFields(text: string): ShapeFields {
  const fields: Record<string, string> = {};
  for (const raw of text.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    const output = eq > 0 ? item.slice(0, eq).trim() : item;
    const path = eq > 0 ? item.slice(eq + 1).trim() : item;
    fields[output] = path;
  }
  return validateShapeFields(fields);
}

function shapeFieldsFromInput(input: string): ShapeFields {
  const text = input.trim();
  if (!text) throw new Error("--fields needs a JSON mapping or a comma list of paths");
  return text.startsWith("{") ? jsonShapeFields(text) : pathListShapeFields(text);
}

interface ShapeCommand {
  args: Args;
  site: string;
  operation: string;
  name?: string;
  fourth?: string;
}

async function shapeListCommand(command: ShapeCommand): Promise<number> {
  const { args, site, operation } = command;
  const entries = await listShapes(site, operation);
  if (has(args, "json")) printJson(entries);
  else if (!entries.length) out(`No shapes saved for ${site} ${operation}.`);
  else for (const entry of entries) out(`${entry.name}\t${JSON.stringify(entry.fields)}`);
  return 0;
}

async function shapeSetCommand(command: ShapeCommand): Promise<number> {
  const { args, site, operation, name, fourth } = command;
  const fieldsInput = flag(args, "fields") ?? fourth;
  if (!fieldsInput) throw new Error(SHAPE_USAGE);
  const entry = await saveShape(site, operation, name as string, shapeFieldsFromInput(fieldsInput));
  if (has(args, "json")) printJson(entry);
  else
    out(
      `Saved shape ${entry.name} for ${entry.site} ${entry.operation}: ${JSON.stringify(entry.fields)}`,
    );
  return 0;
}

async function shapeGetCommand(command: ShapeCommand): Promise<number> {
  const { args, site, operation, name } = command;
  const entry = await getShape(site, operation, name as string);
  if (has(args, "json")) printJson(entry);
  else
    out(`${entry.site} ${entry.operation} ${entry.name}\n${JSON.stringify(entry.fields, null, 2)}`);
  return 0;
}

async function shapeDeleteCommand(command: ShapeCommand): Promise<number> {
  const { args, site, operation, name } = command;
  const removed = await deleteShape(site, operation, name as string);
  if (has(args, "json")) printJson(removed);
  else out(`Deleted shape ${removed.name} for ${removed.site} ${removed.operation}.`);
  return 0;
}

const SHAPE_HANDLERS: Record<string, (command: ShapeCommand) => Promise<number>> = {
  set: shapeSetCommand,
  get: shapeGetCommand,
  list: shapeListCommand,
  delete: shapeDeleteCommand,
};

async function runShapes(args: Args): Promise<number> {
  const [, sub, site, operation, name, fourth] = args.positional;
  const handler = sub ? SHAPE_HANDLERS[sub] : undefined;
  if (!handler || !site || !operation) throw new Error(SHAPE_USAGE);
  if (sub !== "list" && !name) throw new Error(SHAPE_USAGE);
  return handler({
    args,
    site,
    operation,
    ...(name ? { name } : {}),
    ...(fourth ? { fourth } : {}),
  });
}

export const SITES_HELP = `Usage: graft sites [--json] [--all] [shape set|get|list|delete ...]

Mapped sites only: name, operation count, last mapped date. Sites with no operations
and ephemeral loopback/LAN entries (127.0.0.1, 192.168.* and friends) are hidden by
default; --all shows them too. Sites agents may not use at all are kept separately with
\`graft block|unblock|blocked\`.

Saved output shapes (projections) for a mapped operation: \`graft sites shape set <site> <op>
<name> --fields "id,title,items.*.name"\` (or a JSON mapping), then \`graft call <site> <op>
--shape <name>\`. \`shape get\`, \`shape list\` and \`shape delete\` inspect or remove one;
--json prints structured output for every shape subcommand and the site list.`;

export function sitesCliCommand(host?: DaemonHost): Command {
  return {
    name: "sites",
    group: "Explore",
    summary: "list mapped sites (hidden clutter unless --all)",
    help: SITES_HELP,
    run: (args) => runSites(host, args),
  };
}
