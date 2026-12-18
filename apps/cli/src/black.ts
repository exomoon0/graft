import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { graftAppRoot, graftDataDirectory } from "@graft/location";
import type { Command } from "browserkit/dist/usage.js";

// `graft black <args...>`: a thin pass-through to the private graft-black command line. Nothing
// about graft-black is reimplemented here: its arguments, stdin/stdout/stderr and exit code are
// forwarded unchanged. `graft black --help` therefore prints graft-black's own help, and a
// leading `--` (`graft black -- <args>`) is the one separator consumed by graft; every argument
// after it (and every other argument) reaches graft-black verbatim.

export const GRAFT_BLACK_BIN = "GRAFT_BLACK_BIN";
export const BLACK_NOT_FOUND_EXIT = 127;

const DIST_DIR = dirname(fileURLToPath(import.meta.url));
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const BLACK_HELP = `Usage: graft black <graft-black arguments...> [-- ...]
       graft black --help    (forwards to graft-black's own help)

Runs the private graft-black command with its stdin, stdout and stderr inherited, and exits with
its exit code (a child killed by a signal exits as 128 + the signal number). Nothing is parsed
or reimplemented here; graft-black parses its own arguments.

How graft-black is found, in order:
  1. $GRAFT_BLACK_BIN: a .js file run under node, or any executable run directly. If it is set
     but missing, graft fails instead of falling back.
  2. Graft's per-user host-config.json: an optional blackBin field holding an absolute path to
     graft-black's dist/cli.js file or to an executable.
  3. A sibling checkout: ../graft-black/dist/cli.js beside this graft checkout, built.
  4. The standard install path: $XDG_DATA_HOME/graft-black/dist/cli.js, falling back to
     ~/.local/share/graft-black/dist/cli.js when XDG_DATA_HOME is unset.
  5. A graft-black executable on $PATH.

If none is found, graft prints every path it searched, in order, and exits 127. To install:
clone graft-black beside graft and build it, install it under the standard data path, put
graft-black on PATH, or set GRAFT_BLACK_BIN; you can also point the optional blackBin field in
host-config.json at its dist/cli.js or executable.`;

export type BlackSource = "env" | "config" | "sibling" | "xdg" | "path";

export interface BlackResolution {
  /** Absolute path of the cli.js file (viaNode) or of the executable to spawn. */
  file: string;
  /** True when `file` is a JavaScript file to run under node; false to spawn it directly. */
  viaNode: boolean;
  source: BlackSource;
  /** Every candidate tried, in order, including the one that matched. */
  searched: string[];
}

export interface BlackOptions {
  env?: Record<string, string | undefined>;
  /** Directory holding the built CLI (dist/), used to anchor the sibling checkout. */
  cliDir?: string;
  /** Base for a relative GRAFT_BLACK_BIN or blackBin; defaults to the working directory. */
  cwd?: string;
  /** Override for the per-user host-config.json path. */
  hostConfigPath?: string;
  /** Home directory used for the host-config and XDG fallback paths. */
  home?: string;
  /** Override for the resolved absolute path of the running Graft CLI entry. */
  cliEntry?: string;
  /** Override for the resolved Graft data directory passed to graft-black. */
  dataDir?: string;
}

function envOf(options: BlackOptions): Record<string, string | undefined> {
  return options.env ?? process.env;
}

function homeOf(options: BlackOptions, env: Record<string, string | undefined>): string {
  return options.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function siblingCli(cliDir: string): string {
  // dist/ -> cli/ -> apps/ -> this checkout's root, then one level up to the common code root.
  const graftRoot = resolve(cliDir, "..", "..", "..");
  return resolve(graftRoot, "..", "graft-black", "dist", "cli.js");
}

function graftRoot(options: BlackOptions, env: Record<string, string | undefined>): string {
  const configured = env.GRAFT_HOME?.trim();
  if (configured) return resolve(options.cwd ?? process.cwd(), configured);
  return resolve(graftAppRoot({ env: env as NodeJS.ProcessEnv, home: homeOf(options, env) }));
}

function hostConfigPath(options: BlackOptions, env: Record<string, string | undefined>): string {
  if (options.hostConfigPath) return resolve(options.cwd ?? process.cwd(), options.hostConfigPath);
  const configured = env.GRAFT_HOST_CONFIG?.trim();
  if (configured) return resolve(options.cwd ?? process.cwd(), configured);
  return join(graftRoot(options, env), "host-config.json");
}

function configuredBlackBin(
  options: BlackOptions,
  env: Record<string, string | undefined>,
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(hostConfigPath(options, env), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>).blackBin;
    if (typeof value !== "string" || !value.trim()) return undefined;
    return value.trim();
  } catch {
    return undefined;
  }
}

function standardInstallCli(
  options: BlackOptions,
  env: Record<string, string | undefined>,
): string {
  const configured = env.XDG_DATA_HOME?.trim();
  const dataHome = configured || join(homeOf(options, env), ".local", "share");
  return resolve(dataHome, "graft-black", "dist", "cli.js");
}

function pathCandidates(env: Record<string, string | undefined>): string[] {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];
  const names =
    process.platform === "win32"
      ? extensions.map((extension) => `graft-black${extension.toLowerCase()}`)
      : ["graft-black"];
  return dirs.flatMap((dir) => names.map((name) => resolve(dir, name)));
}

interface BlackCandidate {
  file: string;
  viaNode: boolean;
  source: BlackSource;
}

function blackCandidates(
  options: BlackOptions,
  env: Record<string, string | undefined>,
): BlackCandidate[] {
  const candidates: BlackCandidate[] = [];
  const cwd = options.cwd ?? process.cwd();
  const configured = configuredBlackBin(options, env);
  if (configured) {
    const file = resolve(cwd, configured);
    candidates.push({ file, viaNode: extname(file).toLowerCase() === ".js", source: "config" });
  }
  candidates.push({
    file: siblingCli(options.cliDir ?? DIST_DIR),
    viaNode: true,
    source: "sibling",
  });
  candidates.push({ file: standardInstallCli(options, env), viaNode: true, source: "xdg" });
  for (const file of pathCandidates(env)) candidates.push({ file, viaNode: false, source: "path" });
  return candidates;
}

function candidateExists(candidate: BlackCandidate): boolean {
  return candidate.viaNode ? existsSync(candidate.file) : isExecutable(candidate.file);
}

/** Every path `resolveGraftBlack` would try, in order (an env override stands alone). */
export function blackSearchPaths(options: BlackOptions = {}): string[] {
  const env = envOf(options);
  const override = env[GRAFT_BLACK_BIN]?.trim();
  if (override) return [resolve(options.cwd ?? process.cwd(), override)];
  return blackCandidates(options, env).map((candidate) => candidate.file);
}

/** Finds graft-black by the order in BLACK_HELP, or undefined with the searched paths known. */
export function resolveGraftBlack(options: BlackOptions = {}): BlackResolution | undefined {
  const env = envOf(options);
  const searched: string[] = [];
  const override = env[GRAFT_BLACK_BIN]?.trim();
  if (override) {
    const file = resolve(options.cwd ?? process.cwd(), override);
    searched.push(file);
    const candidate: BlackCandidate = {
      file,
      viaNode: extname(file).toLowerCase() === ".js",
      source: "env",
    };
    return candidateExists(candidate) ? { ...candidate, searched } : undefined;
  }
  for (const candidate of blackCandidates(options, env)) {
    searched.push(candidate.file);
    if (candidateExists(candidate)) return { ...candidate, searched };
  }
  return undefined;
}

/** The actionable not-found message: what was searched, in order, and how to install it. */
export function blackNotFoundMessage(options: BlackOptions = {}): string {
  const searched = blackSearchPaths(options);
  const lines = searched.map((path, index) => `  ${index + 1}. ${path}`).join("\n");
  return (
    `graft black: graft-black was not found. Searched, in order:\n${lines}\n` +
    "Install it by cloning graft-black beside this graft checkout and building it, " +
    "installing it under $XDG_DATA_HOME/graft-black or ~/.local/share/graft-black, " +
    "putting a graft-black executable on PATH, setting GRAFT_BLACK_BIN to its cli.js " +
    "or executable, or setting host-config.json blackBin to its absolute cli.js or executable path.\n"
  );
}

function signalExit(signal: string | null): number {
  const signals: Record<string, number | undefined> = osConstants.signals;
  const signo = signal ? signals[signal] : undefined;
  return signo === undefined ? 1 : 128 + signo;
}

function forwardSignals(child: ChildProcess): () => void {
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = (): void => {
      if (!child.killed) child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

export function blackChildEnvironment(
  options: BlackOptions = {},
): Record<string, string | undefined> {
  const env = envOf(options);
  const child: Record<string, string | undefined> = { ...env };
  if (!child.GRAFT_BIN) {
    const entry = options.cliEntry
      ? resolve(options.cliEntry)
      : process.argv[1]
        ? resolve(process.argv[1])
        : resolve(DIST_DIR, "cli.js");
    child.GRAFT_BIN = entry;
  }
  if (!child.GRAFT_DATA_DIR) {
    child.GRAFT_DATA_DIR = options.dataDir
      ? resolve(options.dataDir)
      : graftDataDirectory({ env: env as NodeJS.ProcessEnv, home: homeOf(options, env) });
  }
  return child;
}

function spawnBlack(
  resolved: BlackResolution,
  args: readonly string[],
  options: BlackOptions,
): Promise<number> {
  return new Promise<number>((resolvePromise) => {
    let spawnError: (Error & { code?: string }) | undefined;
    const env = blackChildEnvironment(options);
    const child = resolved.viaNode
      ? spawn(process.execPath, [resolved.file, ...args], { stdio: "inherit", env })
      : spawn(resolved.file, [...args], { stdio: "inherit", env });
    const stopForwarding = forwardSignals(child);
    child.once("error", (error) => {
      spawnError = error as Error & { code?: string };
      process.stderr.write(`graft black: could not start ${resolved.file}: ${error.message}\n`);
    });
    child.once("close", (code, signal) => {
      stopForwarding();
      if (signal) resolvePromise(signalExit(signal));
      else if (spawnError) resolvePromise(spawnError.code === "ENOENT" ? BLACK_NOT_FOUND_EXIT : 1);
      else resolvePromise(code ?? 1);
    });
  });
}

/**
 * Runs graft-black with `args` (everything after `black`), inheriting stdio. Resolves with the
 * exit code graft itself should exit with: the child's code, 128 + signal number when the child
 * was killed by a signal, or 127 when graft-black cannot be found or started.
 */
export async function runBlack(
  args: readonly string[],
  options: BlackOptions = {},
): Promise<number> {
  const resolved = resolveGraftBlack(options);
  if (!resolved) {
    process.stderr.write(blackNotFoundMessage(options));
    return BLACK_NOT_FOUND_EXIT;
  }
  const forwarded = args[0] === "--" ? args.slice(1) : args;
  return spawnBlack(resolved, forwarded, options);
}

export function blackCommand(): Command {
  return {
    name: "black",
    group: "Connect",
    summary: "pass arguments through to graft-black (private browser/network tools)",
    help: BLACK_HELP,
    // cli.ts and cli-main.ts intercept `black` before any argument parsing, so the raw argv is
    // still intact here; this fallback keeps direct in-process calls verbatim too.
    run: async () => {
      const raw = process.argv.slice(2);
      const at = raw.indexOf("black");
      return runBlack(at >= 0 ? raw.slice(at + 1) : []);
    },
  };
}
