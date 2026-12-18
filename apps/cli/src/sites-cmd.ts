import { has, type Args } from "browserkit/dist/args.js";
import { printJson, printRows } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { listSites } from "@browserkit/tools/site-to-api";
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

export const SITES_HELP = `Usage: graft sites [--json] [--all]

Mapped sites only: name, operation count, last mapped date. Sites with no operations
and ephemeral loopback/LAN entries (127.0.0.1, 192.168.* and friends) are hidden by
default; --all shows them too. Sites agents may not use at all are kept separately with
\`graft block|unblock|blocked\`.`;

export function sitesCliCommand(host?: DaemonHost): Command {
  return {
    name: "sites",
    group: "Use a site",
    summary: "list mapped sites (hidden clutter unless --all)",
    help: SITES_HELP,
    run: (args) => runSites(host, args),
  };
}
