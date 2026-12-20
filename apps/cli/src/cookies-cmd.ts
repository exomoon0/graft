import { flag, has, list, type Args } from "browserkit/dist/args.js";
import { out } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";

// `graft cookies`: the existing connected-browser list/export/set/delete/clear actions, plus
// host-only local Chrome profile commands (browsers, profiles, sync). The host-only actions are
// never part of the MCP/LLM tool surface, never use a remote daemon, and never print cookie
// values: only counts and domain metadata leave this process.

import type { CookieSyncReport } from "./cookie-sync.js";

const HOST_ONLY = new Set(["browsers", "profiles", "sync"]);

export const COOKIES_HELP = `Usage: graft cookies browsers [--json]
       graft cookies profiles <browser> [--json]
       graft cookies sync <browser> --source-profile <name> --domain <host> [--domain ...] --to <target-profile> [--json]
       graft cookies list --domain <host> [--values] [--json]
       graft cookies export --domain <host> [--json]
       graft cookies set --domain <host> --name <name> --value <value> [--path /] [--secure] [--http-only]
       graft cookies delete --name <name> --domain <host> [--json]
       graft cookies clear --domain <host> [--json]

Host-only local profile commands (not an MCP/LLM tool; run on this host only):
  browsers                         list local Chrome installs that have Chrome profiles
  profiles <browser>               list profiles in a browser (Default, Profile 1, ...)
  sync <browser> ...               copy scoped cookies from a local Chrome profile into an
                                   existing, stopped Graft-managed profile (--to <name>)

sync copies only cookies in the requested --domain scopes (the domain, its subdomains and
parent-domain cookies that apply to it). It reads the source Chrome cookie database through a
private temporary snapshot, never opening or locking the live database, and leaves the source
strictly read-only. The target profile must already exist (graft browsers create <name>) and be
stopped. Existing destination cookies with the same host, name, path and partition are
replaced; other cookies stay. HttpOnly, Secure, SameSite, expiry, path and partition attributes
are preserved. Cookie values are never printed: output carries counts, domains and paths only.
--domain may be repeated or comma-separated; --json prints one machine-readable report.

The list/export/set/delete/clear actions work on your connected Chrome; --browser <name> picks
one connected Chrome profile (a name from graft browsers). \`cookies export\` seals every value
to an opaque graft-sealed:… placeholder, so an agent reading it can see which cookies exist but
never the raw HttpOnly token. There is no raw cookie value output.`;

function usageSync(): string {
  return (
    "Usage: graft cookies sync <browser> --source-profile <name> --domain <host> " +
    "[--domain ...] --to <target-profile> [--json]"
  );
}

function usageProfiles(): string {
  return "Usage: graft cookies profiles <browser> [--json]";
}

async function browsersAction(args: Args): Promise<number> {
  const { discoverChromeBrowsers } = await import("./cookie-discovery.js");
  const browsers = await discoverChromeBrowsers();
  if (has(args, "json")) {
    out(JSON.stringify({ browsers }, null, 2));
    return 0;
  }
  if (!browsers.length) {
    out("No local Chrome profiles found.");
    return 0;
  }
  for (const browser of browsers)
    out(
      `${browser.id.padEnd(14)} ${browser.label}  ${browser.profiles} profile${browser.profiles === 1 ? "" : "s"}  ${browser.userDataDir}`,
    );
  return 0;
}

async function profilesAction(args: Args): Promise<number> {
  const browser = args.positional[1];
  if (!browser || browser === "") throw new Error(usageProfiles());
  const { listChromeProfiles } = await import("./cookie-discovery.js");
  const profiles = await listChromeProfiles(browser);
  if (has(args, "json")) {
    out(JSON.stringify({ browser, profiles }, null, 2));
    return 0;
  }
  if (!profiles.length) {
    out(`No profiles found for ${browser}.`);
    return 0;
  }
  for (const profile of profiles)
    out(
      `${profile.directory.padEnd(12)} ${profile.displayName}  ${profile.cookieDb ? "cookies database present" : "no cookies database"}`,
    );
  return 0;
}

/** Human summary of a scoped sync: counts and domains only, never cookie values. */
export function formatCookieSyncReport(report: CookieSyncReport): string {
  const lines = [
    `Synced ${report.copied} cookie${report.copied === 1 ? "" : "s"} from ${report.browser} ` +
      `profile ${report.sourceProfile} (${report.sourceProfileName}) into managed profile ${report.targetProfile}.`,
  ];
  for (const domain of report.domains)
    lines.push(
      `  ${domain.domain}: ${domain.copied} copied${domain.replaced ? ` (${domain.replaced} replaced)` : ""}`,
    );
  lines.push("Cookie values were not printed.");
  return lines.join("\n");
}

async function syncAction(args: Args): Promise<number> {
  const browser = args.positional[1];
  const sourceProfile = flag(args, "source-profile");
  const to = flag(args, "to");
  const domains = list(args, "domain");
  if (!browser || !sourceProfile || !to || !domains.length) throw new Error(usageSync());
  const { syncChromeCookies } = await import("./cookie-sync.js");
  const report = await syncChromeCookies({
    browser,
    sourceProfile,
    domains,
    to,
  });
  if (has(args, "json")) {
    out(JSON.stringify(report, null, 2));
    return 0;
  }
  out(formatCookieSyncReport(report));
  return 0;
}

async function hostOnlyAction(host: DaemonHost, action: string, args: Args): Promise<number> {
  if (host.remoteLabel)
    throw new Error(
      `EXECUTION_LOCATION_UNSUPPORTED: graft cookies ${action} is host-only and cannot run against --host ${host.remoteLabel}; run it on that host instead.`,
    );
  if (action === "browsers") return browsersAction(args);
  if (action === "profiles") return profilesAction(args);
  return syncAction(args);
}

/** Replaces browserkit's cookies command with Graft's host-only additions kept separate. */
export function cookiesCliCommand(base: Command, host: DaemonHost): Command {
  return {
    name: "cookies",
    group: base.group,
    summary: "read browser cookies, or sync scoped local Chrome cookies to a managed profile",
    help: COOKIES_HELP,
    run: async (args) => {
      const action = args.positional[0] ?? "list";
      if (!HOST_ONLY.has(action)) return base.run(args);
      return hostOnlyAction(host, action, args);
    },
  };
}
