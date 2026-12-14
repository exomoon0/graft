import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const WINDOWS_SHIM = /\.(?:cmd|bat)$/i;

/** Windows installs pnpm as a .cmd shim; elsewhere it is a normal executable. */
export function pnpmCommand(platform = process.platform) {
  return platform === "win32" ? "pnpm.cmd" : "pnpm";
}

function executableNames(tool, platform) {
  if (platform !== "win32") return [tool];
  return tool === "pnpm" ? ["pnpm.cmd", "pnpm.exe", "pnpm"] : [`${tool}.cmd`, `${tool}.exe`, tool];
}

function isExecutable(path, platform, exists) {
  if (!exists(path)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return exists(path);
  }
}

/** Folders a bare-ssh or non-login shell may miss but pnpm commonly lives in. */
export function pnpmKnownDirs({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const dirs = [];
  if (env.PNPM_HOME) dirs.push(env.PNPM_HOME);
  if (platform === "win32") {
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "pnpm"));
    if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  } else {
    dirs.push(join(homeDir, ".local", "bin"), join(homeDir, ".local", "share", "pnpm"));
    if (platform === "darwin") dirs.push("/opt/homebrew/bin", "/usr/local/bin");
    else dirs.push(join(homeDir, ".npm-global", "bin"));
  }
  return dirs;
}

/**
 * Resolves pnpm without trusting PATH alone: a non-login shell can lack the folder pnpm lives in.
 * Order: PATH, known install folders, then corepack (which ships with Node). Returns
 * `{ command, args }` (args is the prefix before pnpm flags) or undefined when nothing is found.
 */
export function resolvePnpm({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  exists = existsSync,
  nodeDir = dirname(process.execPath),
} = {}) {
  const pathDirs = () =>
    String(env.PATH ?? "")
      .split(platform === "win32" ? ";" : delimiter)
      .filter(Boolean);
  const findIn = (dirs, tool) => {
    for (const dir of dirs)
      for (const name of executableNames(tool, platform)) {
        const candidate = join(dir, name);
        if (isExecutable(candidate, platform, exists)) return candidate;
      }
    return undefined;
  };
  const pnpm =
    findIn(pathDirs(), "pnpm") ?? findIn(pnpmKnownDirs({ platform, env, homeDir }), "pnpm");
  if (pnpm) return { command: pnpm, args: [] };
  const corepack =
    findIn(pathDirs(), "corepack") ??
    findIn([nodeDir, ...pnpmKnownDirs({ platform, env, homeDir })], "corepack");
  if (corepack) return { command: corepack, args: ["pnpm"] };
  return undefined;
}

/** The clear error setup prints when pnpm is unreachable, before anything is built or pulled. */
export function pnpmMissingMessage() {
  return (
    "pnpm was not found on PATH, in ~/.local/bin, or via corepack. " +
    "Install pnpm (or run this from a login shell that has it on PATH), then try again. Nothing was changed."
  );
}

export function requirePnpm(options) {
  const resolved = resolvePnpm(options);
  if (!resolved) throw new Error(pnpmMissingMessage());
  return resolved;
}

/**
 * Runs one setup command without a shell, so a checkout under "Application Support" or any other
 * path with spaces reaches the program as one argument. A Windows .cmd shim cannot start on its
 * own; cmd.exe is needed for that one case, and setup only passes fixed flags through it.
 */
export function runCommand(command, commandArgs, options = {}) {
  const { platform = process.platform, env = process.env, ...execOptions } = options;
  if (platform === "win32" && WINDOWS_SHIM.test(command)) {
    const shell = env.ComSpec || "cmd.exe";
    return execFileSync(shell, ["/d", "/s", "/c", command, ...commandArgs], execOptions);
  }
  return execFileSync(command, commandArgs, execOptions);
}
