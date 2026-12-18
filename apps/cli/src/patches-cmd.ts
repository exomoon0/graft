import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { readConnection, notRunning, type LoopbackConnection } from "./loopback-connections.js";
import type { DaemonHost } from "./host.js";

// `graft patches`: the daemon's Patches mount from the terminal. Pages live under
// `<dataDir>/patches/<slug>/` and are served by the daemon at `/patches/<slug>/` on its
// loopback origin (see patches-connection.json). list shows each slug with its link,
// url prints the base link, open prints one page's link.

export const PATCHES_HELP = `Usage: graft patches [list] [--json]
       graft patches url
       graft patches open <slug>

list     every patch page: its slug and link
url      print the Patches base link (append a slug for one page)
open     print one page's link

Pages are plain HTML/JS an agent composed under the patches directory; the daemon
serves them on loopback only. The same base link shows in graft status.

Patches is the family name for lasting page upgrades, with two kinds: a Boost
(graft boosts) is a single-site change inside Chrome, managed from browser code
(browser.boosts); a Patch page (this command) is a local page for cross-site
dashboards and feeds. The patches-design skill designs Patch pages, and
examples/patches/watcher-dashboard/ (in a checkout, and in the npm package) is the
copyable example.`;

export interface PatchesRemote {
  host: string;
  request(body: Record<string, unknown>): Promise<unknown>;
}

export interface PatchesDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  loadConnection?(): Promise<LoopbackConnection | undefined>;
  listSlugs?(): Promise<string[]>;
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

async function listPatches(
  deps: PatchesDeps,
  connection: LoopbackConnection,
  json: boolean,
): Promise<number> {
  const slugs = await (deps.listSlugs ?? defaultListPatchSlugs)();
  if (json)
    deps.stdout(
      `${JSON.stringify({ url: connection.url, patches: slugs.map((s) => ({ slug: s, url: pageUrl(connection, s) })) }, null, 2)}\n`,
    );
  else if (!slugs.length) deps.stdout("No patches yet.\n");
  else deps.stdout(slugs.map((s) => `${s}  ${pageUrl(connection, s)}`).join("\n") + "\n");
  return 0;
}

/** Runs the command; 2 for usage, 1 when the patches server is not running. */
export async function runPatches(args: Args, deps: PatchesDeps): Promise<number> {
  const [action, slug] = args.positional;
  const json = has(args, "json");
  if (deps.remote) return runRemotePatches(deps, action, slug, json);
  const connection = await (deps.loadConnection ?? (() => readConnection("patches")))();
  if (!connection) {
    deps.stderr(`${notRunning("patches")}\n`);
    return 1;
  }
  if (action === undefined || action === "list") return await listPatches(deps, connection, json);
  if (action === "url") {
    deps.stdout(json ? `${JSON.stringify({ url: connection.url })}\n` : `${connection.url}\n`);
    return 0;
  }
  if (action === "open") {
    if (!slug) {
      deps.stderr("Usage: graft patches open <slug>\n");
      return 2;
    }
    deps.stdout(
      json
        ? `${JSON.stringify({ slug, url: pageUrl(connection, slug) })}\n`
        : `${pageUrl(connection, slug)}\n`,
    );
    return 0;
  }
  deps.stderr(`${PATCHES_HELP}\n`);
  return 2;
}

export function patchesCommand(host?: DaemonHost): Command {
  return {
    name: "patches",
    group: "Browser",
    summary: "agent-composed patch pages: list them, or print the Patches link",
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
          : {}),
      }),
  };
}
