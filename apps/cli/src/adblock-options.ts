import { has, type Args } from "browserkit/dist/args.js";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import type { DaemonHost } from "./host.js";

// Applies the CLI-wide ad/tracker blocker opt-out (`--no-ad-block` or GRAFT_AD_BLOCK=0) to a
// command's host. Leaving it unset keeps the extension's stored `adBlock` setting (on by default).
export function applyAdBlockArgs(host: DaemonHost, args: Args): void {
  if (has(args, "no-ad-block")) host.setAdBlock(false);
  else if (has(args, "ad-block")) host.setAdBlock(true);
  else if (adBlockOptedOutByEnv(adBlockEnvValue())) host.setAdBlock(false);
}
