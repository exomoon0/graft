import { has, type Args } from "browserkit/dist/args.js";
import type { DaemonHost } from "./host.js";
import {
  resolveCliTarget,
  type ResolveTargetOptions,
  type ResolvedRemoteTarget,
} from "./remotes.js";

function stringFlag(args: Args, name: string, usage: string): string | undefined {
  if (!has(args, name)) return undefined;
  const value = args.flags[name];
  if (typeof value !== "string") throw new Error(usage);
  return value;
}

export interface ResolvedArgsTarget {
  target?: ResolvedRemoteTarget;
  browser?: string;
}

/**
 * Reads `--host <name|url>` and `--browser <profile>[@<remote>]` from parsed args. When the browser
 * carries `@<remote>`, the flag is rewritten to the bare profile so downstream commands only ever
 * see the profile name.
 */
export async function resolveArgsTarget(
  args: Args,
  options: ResolveTargetOptions = {},
): Promise<ResolvedArgsTarget> {
  const hostFlag = stringFlag(args, "host", "--host needs a remote name or ws:// / wss:// URL.");
  const browserFlag = stringFlag(
    args,
    "browser",
    "--browser needs a profile name (or <profile>@<remote>).",
  );
  const resolved = await resolveCliTarget({ host: hostFlag, browser: browserFlag }, options);
  if (resolved.browser !== undefined) args.flags.browser = resolved.browser;
  return resolved;
}

/**
 * Applies `--host <name|url>` and `--browser <profile>[@<remote>]` to the CLI's daemon host.
 * Shared by the full command line and the lean `repl` / `call` / `find` / `status` paths.
 */
export async function applyCliTarget(
  host: DaemonHost,
  args: Args,
  options: ResolveTargetOptions = {},
): Promise<void> {
  const resolved = await resolveArgsTarget(args, options);
  if (resolved.target) host.setTarget(resolved.target);
  if (resolved.browser !== undefined) host.pinBrowser(resolved.browser);
}
