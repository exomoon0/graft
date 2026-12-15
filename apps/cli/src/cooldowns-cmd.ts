import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  clearPortalCooldown,
  listPortalCooldowns,
  type PortalCooldown,
} from "@browserkit/credentials";
import { graftDataDirectory } from "@graft/location";

// Persisted per-domain portal cooldowns (cooldowns.json in the data directory): after a
// paywall, CAPTCHA, identity check or throttle on a domain, attempts route straight to a
// human until the cooldown expires instead of burning browser turns. This command inspects
// and clears them; the daemon writes them through the credential channel.

function remainingText(entry: PortalCooldown, now: number): string {
  const seconds = Math.max(0, Math.ceil((entry.until - now) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

async function cooldowns(args: Args): Promise<number> {
  const directory = graftDataDirectory();
  if (has(args, "clear-all")) {
    const cleared = await clearPortalCooldown(directory);
    out(cleared ? "Cleared every portal cooldown." : "No portal cooldowns to clear.");
    return 0;
  }
  if (has(args, "clear")) {
    const site = flag(args, "clear") ?? args.positional[0];
    if (!site) throw new Error("Usage: graft cooldowns --clear <site>");
    const cleared = await clearPortalCooldown(directory, site);
    out(cleared ? `Cleared the cooldown for ${site}.` : `No active cooldown for ${site}.`);
    return 0;
  }
  const entries = await listPortalCooldowns(directory);
  if (has(args, "json")) {
    printJson({ cooldowns: entries });
    return 0;
  }
  if (!entries.length) {
    out("No active portal cooldowns.");
    return 0;
  }
  const now = Date.now();
  for (const entry of entries)
    out(`${entry.domain}  ${entry.kind}  left ${remainingText(entry, now)}  ${entry.reason}`);
  return 0;
}

export function cooldownsCommand(): Command {
  return {
    name: "cooldowns",
    group: "Blocked portals",
    summary: "show or clear the per-domain portal cooldowns (paywall, CAPTCHA, ID check)",
    help: `Usage: graft cooldowns [--json]
       graft cooldowns --clear <site>
       graft cooldowns --clear-all

Lists the domains currently cooling down after a paywall, CAPTCHA, identity check or
throttle, with the time left on each. While a domain cools down, attempts on it route
straight to a human instead of spending browser turns. Matching is by registrable domain
(eTLD+1): clearing toolkit.co.uk also clears app.toolkit.co.uk, never evil.co.uk.`,
    run: (args) => cooldowns(args),
  };
}
