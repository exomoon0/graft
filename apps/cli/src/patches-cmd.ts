import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import type { DaemonHost } from "./host.js";
import {
  hostPatchExportDeps,
  PATCHES_EXPORT_USAGE,
  runPatchesExport,
} from "./patches-export-cmd.js";
import { readConnection, notRunning, type LoopbackConnection } from "./loopback-connections.js";

// `graft patches`: lasting page upgrades in two kinds — site Boosts (managed in Chrome by
// browser.boosts) and local Patch pages under `<dataDir>/patches/<slug>/` served by the daemon on
// its loopback origin. One command lists, shows, enables/disables and opens both kinds.

export const PATCHES_HELP = `Usage: graft patches [list] [--json]
       graft patches show <slug|boostId> [--json]
       graft patches open <slug|boostId> [--json]
       graft patches enable <boostId> [--json]
       graft patches disable <boostId> [--json]
       graft patches export <list|grant|revoke|read|ack> ...
       graft patches url

list     every Patch page and site Boost: id, kind, state and link
show     one Patch page or Boost with its details
open     print one Patch page's link (or a Boost's site link)
enable   turn a site Boost on
disable  turn a site Boost off
url      print the Patches base link (append a slug for one page)

Patches is the family name for lasting page upgrades, with two kinds:
- a Boost is a single-site change inside Chrome, managed from browser code (browser.boosts);
- a Patch page is plain HTML/JS under the patches directory, served by the daemon on loopback
  only. The same base link shows in graft status.

The patches-design skill designs Patch pages, and examples/patches/watcher-dashboard/ (in a
checkout, and in the npm package) is the copyable example. \`graft boosts\` stays available as an
alias for Boost save/get/remove/enable.`;

export interface PatchBoost {
  id?: string;
  name?: string;
  enabled?: boolean;
  sites?: { type?: string; value?: string }[];
  [key: string]: unknown;
}

export interface PatchesRemote {
  host: string;
  request(body: Record<string, unknown>): Promise<unknown>;
}

export interface PatchesDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  loadConnection?(): Promise<LoopbackConnection | undefined>;
  listSlugs?(): Promise<string[]>;
  listBoosts?(): Promise<PatchBoost[]>;
  getBoost?(id: string): Promise<PatchBoost | undefined>;
  setBoostEnabled?(id: string, enabled: boolean): Promise<unknown>;
  runInBrowser?(code: string): Promise<unknown>;
  remote?: PatchesRemote;
}

type RemotePatch = { slug?: unknown; url?: unknown };

async function remotePatchesCall(
  remote: PatchesRemote,
  action: string | undefined,
  slug: string | undefined,
): Promise<{ reply: Record<string, unknown>; patches: RemotePatch[] }> {
  const reply = (await remote.request({
    action: action ?? "list",
    ...(slug ? { slug } : {}),
  })) as Record<string, unknown>;
  if (reply.ok !== true) throw new Error(String(reply.error ?? `patches on ${remote.host} failed`));
  const patches = Array.isArray(reply.patches) ? (reply.patches as RemotePatch[]) : [];
  return { reply, patches };
}

function printRemotePatches(
  deps: PatchesDeps,
  host: string,
  action: string | undefined,
  slug: string | undefined,
  json: boolean,
  reply: Record<string, unknown>,
  patches: RemotePatch[],
): void {
  if (action === "url") {
    const url = String(reply.url ?? "");
    deps.stdout(json ? `${JSON.stringify({ host, url })}\n` : `${url}\n`);
    return;
  }
  if (action === "open") {
    const url = String(patches[0]?.url ?? "");
    deps.stdout(json ? `${JSON.stringify({ host, slug, url })}\n` : `${url}\n`);
    return;
  }
  if (json) {
    deps.stdout(
      `${JSON.stringify(
        {
          host,
          url: reply.url,
          patches: patches.map((entry) => ({ slug: entry.slug, url: entry.url })),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  if (!patches.length) deps.stdout("No patches yet.\n");
  else
    deps.stdout(
      patches.map((entry) => `${String(entry.slug)}  ${String(entry.url)}`).join("\n") + "\n",
    );
}

async function runRemotePatches(
  deps: PatchesDeps,
  action: string | undefined,
  slug: string | undefined,
  json: boolean,
): Promise<number> {
  const remote = deps.remote as PatchesRemote;
  if (action === "open" && !slug) {
    deps.stderr("Usage: graft patches open <slug>\n");
    return 2;
  }
  const { reply, patches } = await remotePatchesCall(remote, action, slug);
  printRemotePatches(deps, remote.host, action, slug, json, reply, patches);
  return 0;
}

/** Slugs with an index.html under the patches directory, sorted. */
export async function defaultListPatchSlugs(): Promise<string[]> {
  const root = join(dataDirectory(), "patches");
  const names = await readdir(root).catch(() => [] as string[]);
  const slugs: string[] = [];
  for (const name of names.sort()) {
    const info = await stat(join(root, name, "index.html")).catch(() => undefined);
    if (info?.isFile()) slugs.push(name);
  }
  return slugs;
}

function pageUrl(connection: LoopbackConnection, slug: string): string {
  return `${connection.origin}/patches/${encodeURIComponent(slug)}/`;
}

function boostId(boost: PatchBoost): string {
  return String(boost.id ?? "");
}

function boostSites(boost: PatchBoost): string {
  return (boost.sites ?? [])
    .map((site) => String(site.value ?? ""))
    .filter(Boolean)
    .join(",");
}

function boostSiteUrl(boost: PatchBoost): string | undefined {
  const first = boost.sites?.find((site) => typeof site.value === "string" && site.value.trim());
  const value = first?.value?.trim();
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  return `https://${value.replace(/^\*\./, "")}/`;
}

function boostLine(boost: PatchBoost): string {
  const state = boost.enabled === false ? "disabled" : "enabled";
  const sites = boostSites(boost);
  return `boost  ${boostId(boost)}  ${String(boost.name ?? "")}  ${state}${sites ? `  ${sites}` : ""}`;
}

async function safeBoosts(deps: PatchesDeps): Promise<PatchBoost[]> {
  if (!deps.listBoosts) return [];
  return deps.listBoosts().catch(() => []);
}

async function listPatches(
  deps: PatchesDeps,
  connection: LoopbackConnection,
  json: boolean,
): Promise<number> {
  const slugs = await (deps.listSlugs ?? defaultListPatchSlugs)();
  const boosts = await safeBoosts(deps);
  if (json)
    deps.stdout(
      `${JSON.stringify(
        {
          url: connection.url,
          patches: slugs.map((slug) => ({ slug, url: pageUrl(connection, slug) })),
          boosts,
        },
        null,
        2,
      )}\n`,
    );
  else {
    const lines = [
      ...slugs.map((slug) => `page  ${slug}  ${pageUrl(connection, slug)}`),
      ...boosts.map(boostLine),
    ];
    deps.stdout(lines.length ? lines.join("\n") + "\n" : "No patches yet.\n");
  }
  return 0;
}

async function showPatch(
  deps: PatchesDeps,
  connection: LoopbackConnection | undefined,
  target: string,
  json: boolean,
): Promise<number> {
  const slugs = connection ? await (deps.listSlugs ?? defaultListPatchSlugs)() : [];
  if (connection && slugs.includes(target)) {
    const url = pageUrl(connection, target);
    deps.stdout(
      json
        ? `${JSON.stringify({ kind: "page", slug: target, url }, null, 2)}
`
        : `page  ${target}  ${url}
`,
    );
    return 0;
  }
  const boost = deps.getBoost ? await deps.getBoost(target).catch(() => undefined) : undefined;
  if (boost) {
    deps.stdout(
      json
        ? `${JSON.stringify({ kind: "boost", ...boost }, null, 2)}
`
        : `${boostLine(boost)}
`,
    );
    return 0;
  }
  if (!connection) {
    deps.stderr(`${notRunning("patches")}\n`);
    return 1;
  }
  deps.stderr(`No patch or boost ${target}.\n`);
  return 1;
}

async function openPatch(
  deps: PatchesDeps,
  connection: LoopbackConnection | undefined,
  target: string,
  json: boolean,
): Promise<number> {
  const slugs = connection ? await (deps.listSlugs ?? defaultListPatchSlugs)() : [];
  if (connection && slugs.includes(target)) {
    const url = pageUrl(connection, target);
    deps.stdout(json ? `${JSON.stringify({ kind: "page", slug: target, url })}\n` : `${url}\n`);
    return 0;
  }
  const boost = deps.getBoost ? await deps.getBoost(target).catch(() => undefined) : undefined;
  if (boost) {
    const url = boostSiteUrl(boost);
    if (!url) {
      deps.stderr(`Boost ${target} has no site URL to open.\n`);
      return 1;
    }
    deps.stdout(json ? `${JSON.stringify({ kind: "boost", id: target, url })}\n` : `${url}\n`);
    return 0;
  }
  if (!connection) {
    deps.stderr(`${notRunning("patches")}\n`);
    return 1;
  }
  deps.stderr(`No patch or boost ${target}.\n`);
  return 1;
}

async function toggleBoost(
  deps: PatchesDeps,
  action: "enable" | "disable",
  target: string | undefined,
  json: boolean,
): Promise<number> {
  if (!target) {
    deps.stderr(`Usage: graft patches ${action} <boostId>\n`);
    return 2;
  }
  const slugs = await (deps.listSlugs ?? defaultListPatchSlugs)();
  if (slugs.includes(target)) {
    deps.stderr(`Patch page ${target} is always served; enable/disable applies to site Boosts.\n`);
    return 2;
  }
  if (!deps.setBoostEnabled) {
    deps.stderr(
      "Boosts need a running Graft browser; graft patches enable/disable applies to site Boosts.\n",
    );
    return 1;
  }
  try {
    const enabled = action === "enable";
    await deps.setBoostEnabled(target, enabled);
    deps.stdout(
      json
        ? `${JSON.stringify({ kind: "boost", id: target, enabled })}\n`
        : `${enabled ? "Enabled" : "Disabled"} boost ${target}.\n`,
    );
    return 0;
  } catch (error) {
    deps.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function missingPatches(deps: PatchesDeps): number {
  deps.stderr(`${notRunning("patches")}\n`);
  return 1;
}

async function connectedAction(
  deps: PatchesDeps,
  connection: LoopbackConnection | undefined,
  action: string,
  target: string | undefined,
  json: boolean,
): Promise<number> {
  if (action === "list")
    return connection ? await listPatches(deps, connection, json) : missingPatches(deps);
  if (action === "url") {
    if (!connection) return missingPatches(deps);
    deps.stdout(json ? `${JSON.stringify({ url: connection.url })}\n` : `${connection.url}\n`);
    return 0;
  }
  if (action === "show" || action === "open") {
    if (!target) {
      deps.stderr(`Usage: graft patches ${action} <slug|boostId>\n`);
      return 2;
    }
    return action === "show"
      ? await showPatch(deps, connection, target, json)
      : await openPatch(deps, connection, target, json);
  }
  deps.stderr(`${PATCHES_HELP}\n`);
  return 2;
}

/** Runs the command; 2 for usage, 1 when the patches server is not running or a target is missing. */
export async function runPatches(args: Args, deps: PatchesDeps): Promise<number> {
  const [action = "list", target] = args.positional;
  const json = has(args, "json");
  if (deps.remote) return runRemotePatches(deps, action, target, json);
  if (action === "export") {
    if (!deps.runInBrowser) {
      deps.stderr(`Patch exports need a running Graft browser.\n${PATCHES_EXPORT_USAGE}\n`);
      return 1;
    }
    return runPatchesExport(args, {
      stdout: deps.stdout,
      stderr: deps.stderr,
      runInBrowser: deps.runInBrowser,
    });
  }
  if (action === "enable" || action === "disable") return toggleBoost(deps, action, target, json);
  const connection = await (deps.loadConnection ?? (() => readConnection("patches")))();
  return connectedAction(deps, connection, action, target, json);
}

function hostBoostDeps(
  host: DaemonHost,
): Pick<PatchesDeps, "listBoosts" | "getBoost" | "setBoostEnabled"> {
  return {
    listBoosts: async () => {
      const value = await host.runInBrowser("return await browser.boosts.list()", {
        session: "cli",
      });
      return Array.isArray(value) ? (value as PatchBoost[]) : [];
    },
    getBoost: async (id) =>
      (await host.runInBrowser(`return await browser.boosts.get(${JSON.stringify(id)})`, {
        session: "cli",
      })) as PatchBoost | undefined,
    setBoostEnabled: async (id, enabled) =>
      host.runInBrowser(`return await browser.boosts.enable(${JSON.stringify(id)}, ${enabled})`, {
        session: "cli",
      }),
  };
}

export function patchesCommand(host?: DaemonHost): Command {
  return {
    name: "patches",
    group: "Automate",
    summary:
      "lasting page upgrades: site Boosts and local Patch pages (list, show, enable/disable, open)",
    help: PATCHES_HELP,
    run: (args) =>
      runPatches(args, {
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        ...(host?.hasRemoteTarget()
          ? {
              remote: {
                host: host.remoteLabel ?? "remote",
                request: async (body) => {
                  const client = await host.connect();
                  return client.patches(body as Parameters<typeof client.patches>[0]);
                },
              },
            }
          : host
            ? { ...hostBoostDeps(host), ...hostPatchExportDeps(host) }
            : {}),
      }),
  };
}
