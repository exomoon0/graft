import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { ProfileManager, validateProfileName, type ProfileEntry } from "./profile-manager.js";
import {
  ProfileUsageError,
  validateProxyPacUrl,
  validateProxyServer,
  type ProxyRouting,
} from "./profile-proxy.js";
import { runSandbox } from "./sandbox-cmd.js";
import type { DaemonHost } from "./host.js";

// Each Chrome profile running Graft is one browser. Naming one ("eval") lets
// `--browser eval` keep its sessions in that profile only. A managed profile
// (create/launch/stop) is a named --user-data-dir Chrome this command starts and stops.

interface Browser {
  clientInstanceId: string;
  name?: string;
  tabs: number;
  sites: string[];
}

export function formatBrowser(browser: Browser): string {
  const name = browser.name ?? "(no name)";
  const sites = browser.sites.slice(0, 4).join(", ");
  return `${browser.clientInstanceId.slice(0, 8)}  ${name.padEnd(12)}  ${browser.tabs} tabs${sites ? `  ${sites}` : ""}`;
}

export function formatProfile(entry: ProfileEntry): string {
  const pid = entry.pid !== undefined ? String(entry.pid) : "-";
  const id = entry.clientInstanceId ? `  ${entry.clientInstanceId.slice(0, 8)}` : "";
  const readiness =
    entry.status === "running" && entry.readiness && entry.readiness !== "stopped"
      ? ` (${entry.readiness})`
      : "";
  return `${entry.name.padEnd(16)} ${entry.status.padEnd(7)}${readiness} pid ${pid}  port ${entry.port}${id}`;
}

function manager(controlReady?: (clientInstanceId: string) => Promise<boolean>): ProfileManager {
  return new ProfileManager({
    dataDir: dataDirectory(),
    ...(controlReady ? { controlReady } : {}),
  });
}

/**
 * The proxy routing flags of a launch/ensure command: --proxy-server <scheme://host:port> or
 * --proxy-pac-url <url>, never both. Neither flag means "reuse stored routing"; a bare flag
 * without a value, both flags, or an invalid value is a usage error (exit 2).
 */
export function proxyRoutingFromArgs(args: Args): ProxyRouting {
  const server = args.flags["proxy-server"];
  const pac = args.flags["proxy-pac-url"];
  if (server !== undefined && pac !== undefined)
    throw new ProfileUsageError(
      "--proxy-server and --proxy-pac-url cannot be used together; pass only one proxy routing flag.",
    );
  if (server === true)
    throw new ProfileUsageError(
      "--proxy-server needs a value: --proxy-server <scheme://host:port> (scheme http, https, socks4 or socks5, with a port).",
    );
  if (pac === true)
    throw new ProfileUsageError("--proxy-pac-url needs a value: --proxy-pac-url <http(s) URL>.");
  if (typeof server === "string") return { proxyServer: validateProxyServer(server) };
  if (typeof pac === "string") return { proxyPacUrl: validateProxyPacUrl(pac) };
  return {};
}

function booleanFlagValue(flagName: string, raw: string | true): boolean {
  if (raw === true) return true;
  const text = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  throw new ProfileUsageError(
    `--${flagName} must be true or false (got "${raw}"). ` +
      `Use --${flagName} false or --no-${flagName} to fail closed.`,
  );
}

function policyFlag(args: Args, flagName: string): boolean | undefined {
  const raw = args.flags[flagName];
  const negativeName = `no-${flagName}`;
  const rawNegative = args.flags[negativeName];
  if (raw !== undefined && rawNegative !== undefined)
    throw new ProfileUsageError(
      `--${flagName} and --${negativeName} cannot be used together; pass only one.`,
    );
  if (rawNegative !== undefined) {
    if (rawNegative !== true)
      throw new ProfileUsageError(`--${negativeName} does not take a value.`);
    return false;
  }
  if (raw === undefined) return undefined;
  return booleanFlagValue(flagName, raw);
}

/**
 * Network-policy flags of a launch/ensure command: --allow-private-network <true|false> and
 * --allow-loopback <true|false> (also --no-allow-private-network / --no-allow-loopback).
 * Omitted flags reuse the stored profile policy; both default to true for local dev.
 */
export function networkPolicyFromArgs(args: Args): {
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
} {
  const allowPrivateNetwork = policyFlag(args, "allow-private-network");
  const allowLoopback = policyFlag(args, "allow-loopback");
  return {
    ...(allowPrivateNetwork !== undefined ? { allowPrivateNetwork } : {}),
    ...(allowLoopback !== undefined ? { allowLoopback } : {}),
  };
}

async function managedList(args: Args): Promise<number> {
  const list = await manager().list();
  if (has(args, "json")) printJson({ profiles: list });
  else if (list.length) for (const entry of list) out(formatProfile(entry));
  else out("No managed profiles. Create one: graft browsers create <name>.");
  return 0;
}

async function controlReadyFor(host: DaemonHost, clientInstanceId: string): Promise<boolean> {
  try {
    const reply = await host.browsers();
    const list = (reply.browsers as Browser[] | undefined) ?? [];
    return list.some((browser) => browser.clientInstanceId === clientInstanceId);
  } catch {
    return false;
  }
}

async function createManaged(args: Args, name: string, profiles: ProfileManager): Promise<number> {
  const entry = await profiles.create(name);
  out(
    has(args, "json")
      ? JSON.stringify(entry)
      : `Profile ${entry.name} ready (${entry.userDataDir}). Launch it: graft browsers launch ${entry.name}.`,
  );
  return 0;
}

async function stopManaged(args: Args, name: string, profiles: ProfileManager): Promise<number> {
  const stopped = await profiles.stop(name);
  out(
    has(args, "json")
      ? JSON.stringify(stopped)
      : stopped.wasRunning
        ? `Stopped profile ${name}.`
        : `Profile ${name} is not running.`,
  );
  return 0;
}

function launchLine(name: string, entry: ProfileEntry): string {
  if (entry.readiness === "process_started")
    return `Profile ${name} process started (pid ${entry.pid}, port ${entry.port}) but is not control-ready. ${entry.nextStep ?? ""}`.trim();
  return entry.reused
    ? `Profile ${name} is already running (pid ${entry.pid}, port ${entry.port}); reusing it.`
    : `Launched profile ${name} (pid ${entry.pid}, port ${entry.port}). Use it with --browser ${name}.`;
}

function locationFromArgs(args: Args): { timezone?: string; locale?: string } {
  const timezone = flag(args, "timezone");
  const locale = flag(args, "locale");
  return {
    ...(timezone !== undefined ? { timezone } : {}),
    ...(locale !== undefined ? { locale } : {}),
  };
}

async function launchManaged(args: Args, name: string, profiles: ProfileManager): Promise<number> {
  const port = args.flags.port !== undefined ? Number(args.flags.port) : undefined;
  const entry = await profiles.launch(name, {
    headless: has(args, "headless"),
    port,
    ...proxyRoutingFromArgs(args),
    ...networkPolicyFromArgs(args),
    ...locationFromArgs(args),
  });
  out(has(args, "json") ? JSON.stringify(entry) : launchLine(name, entry));
  return entry.readiness === "process_started" ? 1 : 0;
}

function ensureLine(name: string, entry: ProfileEntry): string {
  const how = entry.restarted ? " (restarted)" : entry.reused ? " (reused)" : "";
  const at = `pid ${entry.pid}, port ${entry.port}`;
  if (entry.readiness === "control_ready") return `Profile ${name} control-ready (${at})${how}.`;
  if (entry.readiness === "extension_connected")
    return `Profile ${name} extension connected but not control-ready (${at})${how}. ${entry.nextStep ?? ""}`.trim();
  if (entry.readiness === "process_started")
    return `Profile ${name} process started only (${at}); extension not connected. ${entry.nextStep ?? ""}`.trim();
  return `Profile ${name} is ${entry.status}.`;
}

async function removeManaged(args: Args, name: string, profiles: ProfileManager): Promise<number> {
  const removed = await profiles.remove(name);
  out(
    has(args, "json")
      ? JSON.stringify(removed)
      : removed.wasRunning
        ? `Removed profile ${name} (its Chrome was running and was stopped first).`
        : `Removed profile ${name}.`,
  );
  return 0;
}

async function managedOne(
  host: DaemonHost,
  action: string,
  target: string | undefined,
  args: Args,
): Promise<number> {
  const profiles = action === "ensure" ? manager((id) => controlReadyFor(host, id)) : manager();
  const name = validateProfileName(target);
  if (action === "create") return createManaged(args, name, profiles);
  if (action === "stop") return stopManaged(args, name, profiles);
  if (action === "remove") return removeManaged(args, name, profiles);
  if (action === "ensure") return ensureManaged(args, name, profiles);
  return launchManaged(args, name, profiles);
}

/** Shared by `graft browsers` and the `graft profile` alias for managed profile actions. */
export async function runManagedProfileAction(
  host: DaemonHost,
  action: string,
  target: string | undefined,
  args: Args,
): Promise<number> {
  if (action === "list") return managedList(args);
  return managedOne(host, action, target, args);
}

/** `graft browsers ensure <name>`: quiet reuse or relaunch of a managed profile. */
async function ensureManaged(args: Args, name: string, profiles: ProfileManager): Promise<number> {
  const port = args.flags.port !== undefined ? Number(args.flags.port) : undefined;
  const entry = await profiles.ensureRunning(name, {
    headless: has(args, "headless"),
    port,
    ...proxyRoutingFromArgs(args),
    ...networkPolicyFromArgs(args),
    ...locationFromArgs(args),
  });
  out(has(args, "json") ? JSON.stringify(entry) : ensureLine(name, entry));
  return entry.readiness === "control_ready" ? 0 : 1;
}

export const MANAGED_PROFILE_ACTIONS = new Set([
  "list",
  "create",
  "launch",
  "open",
  "stop",
  "ensure",
  "remove",
]);
const MANAGED_ACTIONS = MANAGED_PROFILE_ACTIONS;

/** `graft browsers sandbox [url]` / `... sandbox stop <name>`: the sandbox runner, locally managed. */
async function sandboxAction(
  args: Args,
  target: string | undefined,
  name: string | undefined,
): Promise<number> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await runSandbox(
      {
        flags: args.flags,
        positional: target === "stop" ? ["stop", name ?? ""] : target ? [target] : [],
      },
      {
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        manager: manager(),
        signal: controller.signal,
      },
    );
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function browsers(host: DaemonHost, args: Args): Promise<number> {
  const [action, target, name] = args.positional;
  if (action === "sandbox") return sandboxAction(args, target, name);
  if (action === "list") return managedList(args);
  if (action && MANAGED_ACTIONS.has(action)) return managedOne(host, action, target, args);
  if (action && action !== "name")
    throw new Error("Usage: graft browsers [name <id|name> <new name>]");
  if (action === "name" && (!target || name === undefined))
    throw new Error('Usage: graft browsers name <id|name> <new name>   ("" clears it)');
  return connectedList(host, args, action, target, name);
}

async function connectedList(
  host: DaemonHost,
  args: Args,
  action: string | undefined,
  target: string | undefined,
  name: string | undefined,
): Promise<number> {
  const reply = await host.browsers(
    action === "name" ? { browser: String(target), name: String(name) } : undefined,
  );
  if (reply.error) throw new Error(String(reply.error));
  const list = (reply.browsers as Browser[] | undefined) ?? [];
  if (has(args, "json")) printJson({ browsers: list });
  else if (list.length) for (const browser of list) out(formatBrowser(browser));
  else out("No browser is connected. Open Chrome with Graft loaded.");
  return 0;
}

export function browsersCommands(host: DaemonHost): Command[] {
  return [
    {
      name: "browsers",
      group: "Control",
      summary: "list the connected Chrome profiles, or manage named ones",
      help: `Usage: graft browsers [--json]
       graft browsers list [--json]
       graft browsers create <name>
       graft browsers launch|open <name> [--headless] [--port <n>] [--proxy-server <scheme://host:port> | --proxy-pac-url <url>]
         [--allow-private-network <true|false>] [--allow-loopback <true|false>] [--json]
       graft browsers ensure <name> [--headless] [--port <n>] [--proxy-server <scheme://host:port> | --proxy-pac-url <url>]
         [--allow-private-network <true|false>] [--allow-loopback <true|false>] [--json]
       graft browsers stop|remove <name>
       [--timezone <iana>] [--locale <tag>]
       graft browsers sandbox [url] [--headless] [--port <n>] [--ttl <seconds>]
       graft browsers sandbox stop <name>
       graft browsers name <id|name> <new name>

Lists each connected Chrome profile running Graft: its id, its name, and the sites open in it.
A name (for example "eval") lets \`--browser eval\` keep sessions in that profile only.
<id> may be the first characters shown. An empty name ("") clears it.

Managed profiles are named Chrome instances with their own cookies/login, started with the
Graft extension loaded. Same account, parallel work: one profile, separate --session values.
Different accounts on one site: graft browsers create <name>, graft browsers launch <name>,
then --browser <name>. Launching a running profile reuses it; stop ends only that profile.
ensure quietly reuses a running, answering profile (never focusing it) or relaunches a stopped
or crashed managed one; user-owned profiles are never stopped by it. It reports readiness as
control_ready, extension_connected or process_started, with the exact next step when only the
Chrome process is live. --json includes readiness, extensionConnected, controlReady and nextStep.
Proxy routing is per managed profile: pass --proxy-server <scheme://host:port> (scheme http,
https, socks4 or socks5, with a port) or --proxy-pac-url <url> (http/https PAC URL), never
both. The chosen routing is stored on the profile: later launches that omit the flags reuse
the stored routing, and passing a flag for a stopped profile replaces it (the other kind is
cleared). A running profile is reused only when the requested routing matches its stored
routing; to change routing, stop the profile first. Profiles launched without either flag
keep no proxy routing.
Every fixed-route or direct launch also goes through a per-profile loopback network-policy guard
proxy, which checks every HTTP request, WebSocket upgrade and CONNECT tunnel before opening a
socket: cloud instance-metadata endpoints (169.254.169.254, 169.254.170.2,
metadata.google.internal, metadata.goog and link-local metadata IPv6) are always blocked, and
DNS answers into blocked ranges are refused and pinned. --allow-private-network and
--allow-loopback default to true for local development; pass false (or
--no-allow-private-network / --no-allow-loopback) to fail closed for private network or
loopback destinations. The chosen policy is stored on the profile and reused when omitted; a
running profile with a different policy must be stopped first. With --proxy-server configured,
the guard chains through that upstream proxy; --proxy-pac-url keeps Chrome's PAC routing.
Chrome is found per platform (macOS app bundles, Windows Program Files, Linux PATH and the
Playwright cache; GRAFT_CHROME_BIN overrides). --no-sandbox is added only on Linux, only
headless, and only in a server environment (root, CI, or GRAFT_CHROME_NO_SANDBOX).

sandbox opens a throwaway profile for untrusted pages (its own empty folder, no extension
loaded, your daily Chrome untouched) and destroys it on Ctrl+C, window close, or --ttl;
see graft sandbox --help.`,
      run: (args) => browsers(host, args),
    },
  ];
}
