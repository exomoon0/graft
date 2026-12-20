import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { MANAGED_PROFILE_ACTIONS, runManagedProfileAction } from "./browsers.js";
import type { DaemonHost } from "./host.js";

// `graft profile` is the alias for the managed-profile building block already behind
// `graft browsers create|launch|stop|ensure|list`. It keeps the older single fresh-profile
// browserkit actions (`path`, `install`, `proxy`, and `launch` with no profile name) working
// untouched for backwards compatibility.

const LEGACY_PROFILE_ACTIONS = new Set(["path", "install", "proxy"]);

function delegateLegacy(base: Command, args: Args): Promise<number> {
  return base.run(args);
}

export function profileAliasCommand(base: Command | undefined, host: DaemonHost): Command {
  const help = [
    `Usage: graft profile list [--json]
       graft profile create <name>
       graft profile launch|open <name> [--headless] [--port <n>]
         [--proxy-server <scheme://host:port> | --proxy-pac-url <url>]
         [--allow-private-network <true|false>] [--allow-loopback <true|false>]
         [--timezone <iana>] [--locale <tag>] [--json]
       graft profile ensure <name> [--headless] [--port <n>]
         [--proxy-server <scheme://host:port> | --proxy-pac-url <url>]
         [--allow-private-network <true|false>] [--allow-loopback <true|false>]
         [--timezone <iana>] [--locale <tag>] [--json]
       graft profile stop <name>
       graft profile remove <name>

Alias for 'graft browsers' managed-profile actions. A managed profile is a named Chrome
--user-data-dir with its own cookies and login, started with the Graft extension loaded. Creating
a profile only prepares the folder; launch/ensure start Chrome through the network-policy guard
proxy and store the chosen proxy routing, timezone (applied as TZ) and locale (--locale) on the
profile. 'graft profile list' lists managed profiles; 'graft browsers' lists connected Chrome
profiles. remove stops the profile's Chrome first, then deletes only its managed folder.

The original single profile actions stay available unchanged:
  graft profile path
  graft profile install
  graft profile launch [--url <url>] [--proxy-server ...] [--proxy-rule ...]
  graft profile proxy set|show|clear [--proxy-server ...] [--proxy-rule ...]`,
    base ? `\n\n${base.help}` : "",
  ].join("");

  return {
    name: "profile",
    group: "Control",
    summary: "manage named Chrome profiles (alias for graft browsers managed profiles)",
    help,
    run: async (args) => {
      const [action, target] = args.positional;
      const wanted = action ?? "";
      if (LEGACY_PROFILE_ACTIONS.has(wanted)) {
        if (!base) throw new Error(`Usage: graft profile ${wanted}`);
        return delegateLegacy(base, args);
      }
      if (wanted === "launch" && !target) {
        if (!base) throw new Error("Usage: graft profile launch <name>");
        return delegateLegacy(base, args);
      }
      if (!wanted) {
        if (!base) throw new Error("Usage: graft profile list");
        return delegateLegacy(base, { ...args, positional: ["path"] });
      }
      if (!MANAGED_PROFILE_ACTIONS.has(wanted))
        throw new Error(
          "Usage: graft profile list|create|launch|open|stop|ensure|remove <name> (or path|install|proxy)",
        );
      if (wanted === "list" && has(args, "json"))
        return runManagedProfileAction(host, "list", target, args);
      return runManagedProfileAction(host, wanted, target, args);
    },
  };
}
