import { lstatSync, realpathSync, readlinkSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, sep, win32 } from "node:path";

// Path safety for managed and ephemeral Chrome profiles. Everything here fails closed: a
// sandbox directory may only be the exact managed folder for its name, may never be or cross a
// symlink, and may never be a real Chrome, Chromium, Brave or Edge user-data directory (or sit
// inside one). Nothing in this module creates, changes or deletes anything.

export interface BrowserPathOptions {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Extra roots to treat as real browser user-data directories (tests, custom installs). */
  extraDirs?: readonly string[];
}

/** Standard real Chrome/Chromium/Brave/Edge user-data roots for the current OS (and home). */
export function browserUserDataDirs(options: BrowserPathOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const path = platform === "win32" ? win32 : posix;
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const dirs: string[] = [];
  if (platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    dirs.push(
      path.join(base, "Google", "Chrome"),
      path.join(base, "Google", "Chrome Beta"),
      path.join(base, "Google", "Chrome Canary"),
      path.join(base, "Google", "Chrome Dev"),
      path.join(base, "Chromium"),
      path.join(base, "BraveSoftware"),
      path.join(base, "Microsoft Edge"),
      path.join(base, "Microsoft Edge Beta"),
      path.join(base, "Microsoft Edge Dev"),
      path.join(base, "Microsoft Edge Canary"),
    );
  } else if (platform === "win32") {
    dirs.push(
      path.join(localAppData, "Google", "Chrome", "User Data"),
      path.join(localAppData, "Google", "Chrome Beta", "User Data"),
      path.join(localAppData, "Google", "Chrome SxS", "User Data"),
      path.join(localAppData, "Chromium", "User Data"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      path.join(localAppData, "Microsoft", "Edge", "User Data"),
      path.join(localAppData, "Microsoft", "Edge Beta", "User Data"),
      path.join(localAppData, "Microsoft", "Edge Dev", "User Data"),
      path.join(localAppData, "Microsoft", "Edge SxS", "User Data"),
    );
  } else {
    const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
    dirs.push(
      path.join(config, "google-chrome"),
      path.join(config, "google-chrome-beta"),
      path.join(config, "google-chrome-unstable"),
      path.join(config, "chromium"),
      path.join(config, "BraveSoftware"),
      path.join(config, "microsoft-edge"),
      path.join(config, "microsoft-edge-beta"),
      path.join(config, "microsoft-edge-dev"),
      path.join(home, "snap", "chromium"),
      path.join(home, "snap", "brave"),
      path.join(home, ".var", "app", "org.chromium.Chromium"),
      path.join(home, ".var", "app", "com.google.Chrome"),
      path.join(home, ".var", "app", "com.google.ChromeDev"),
      path.join(home, ".var", "app", "com.brave.Browser"),
      path.join(home, ".var", "app", "com.microsoft.Edge"),
    );
  }
  return [...new Set([...dirs, ...(options.extraDirs ?? [])].map((dir) => path.resolve(dir)))];
}

function normalise(path: string, platform: NodeJS.Platform): string {
  const absolute = resolve(path);
  return platform === "win32" && absolute.length > 3 ? absolute.toLowerCase() : absolute;
}

function pathIsInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const relative = normalise(child, platform);
  const base = normalise(parent, platform);
  if (relative === base) return true;
  const separator = platform === "win32" ? "\\" : sep;
  return relative.startsWith(base.endsWith(separator) ? base : `${base}${separator}`);
}

/** Resolve symlinks on `path`, including dangling links and missing trailing segments. */
export function resolveRealPath(path: string, depth = 0): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length > 0 ? join(real, ...missing.reverse()) : real;
    } catch {
      if (depth < 32) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const target = resolve(dirname(current), readlinkSync(current));
            const real = resolveRealPath(target, depth + 1);
            return missing.length > 0 ? join(real, ...missing.reverse()) : real;
          }
        } catch {
          // Not a link; keep walking up.
        }
      }
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** A real browser profile carries Local State or a Default cookie jar. */
export function looksLikeBrowserProfile(dir: string): boolean {
  return (
    existsSync(join(dir, "Local State")) ||
    existsSync(join(dir, "Default", "Cookies")) ||
    existsSync(join(dir, "Default", "Network", "Cookies")) ||
    existsSync(join(dir, "Default", "Preferences"))
  );
}

function ancestorLooksLikeBrowserProfile(path: string): boolean {
  let current = resolve(path);
  for (;;) {
    if (looksLikeBrowserProfile(current)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function assertNotBrowserPath(path: string, options: BrowserPathOptions): void {
  const platform = options.platform ?? process.platform;
  const lexical = resolve(path);
  const real = resolveRealPath(lexical);
  for (const root of browserUserDataDirs(options)) {
    const realRoot = resolveRealPath(root);
    if (
      pathIsInside(lexical, root, platform) ||
      pathIsInside(real, root, platform) ||
      pathIsInside(lexical, realRoot, platform) ||
      pathIsInside(real, realRoot, platform)
    ) {
      throw new Error(
        `Refusing to touch ${lexical}: it is inside a real Chrome/Chromium/Brave/Edge user-data path (${root}). Nothing was modified or deleted.`,
      );
    }
  }
  // Graft's own managed profile folder legitimately gains Local State/Cookies once Chrome
  // launches, so check the path itself is not a profile but only its ancestors above the
  // managed leaf: a data directory nested inside a real profile still fails closed.
  if (
    ancestorLooksLikeBrowserProfile(dirname(lexical)) ||
    ancestorLooksLikeBrowserProfile(dirname(real))
  ) {
    throw new Error(
      `Refusing to touch ${lexical}: it looks like a real browser profile (Local State or Default/Cookies found). Nothing was modified or deleted.`,
    );
  }
}

function assertManagedRoot(
  dataDir: string,
  name: string,
  options: BrowserPathOptions,
): { root: string; exists: boolean } {
  const root = join(resolve(dataDir), "chrome-profiles");
  const realBase = resolveRealPath(resolve(dataDir));
  const realExpectedRoot = join(realBase, "chrome-profiles");
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (rootInfo?.isSymbolicLink())
    throw new Error(
      `Refusing to touch profile ${name}: the managed profiles folder is a symlink (${root}). Nothing was stopped or deleted.`,
    );
  if (rootInfo && !rootInfo.isDirectory())
    throw new Error(
      `Refusing to touch profile ${name}: the managed profiles path is not a directory (${root}). Nothing was stopped or deleted.`,
    );
  if (rootInfo) {
    const realRoot = resolveRealPath(root);
    if (
      realRoot !== realExpectedRoot ||
      !pathIsInside(realRoot, realBase, options.platform ?? process.platform)
    )
      throw new Error(
        `Refusing to touch profile ${name}: the managed profiles folder resolves outside its root (${realRoot}). Nothing was stopped or deleted.`,
      );
  }
  return { root, exists: Boolean(rootInfo) };
}

function assertProfileLeaf(
  resolved: string,
  name: string,
  root: string,
  rootExists: boolean,
  options: BrowserPathOptions,
): void {
  const dirInfo = lstatSync(resolved, { throwIfNoEntry: false });
  if (dirInfo?.isSymbolicLink())
    throw new Error(
      `Refusing to touch profile ${name}: its folder is a symlink (${resolved}). ` +
        "Nothing was stopped or deleted.",
    );
  if (dirInfo && !dirInfo.isDirectory())
    throw new Error(
      `Refusing to touch profile ${name}: its folder is not a directory (${resolved}). ` +
        "Nothing was stopped or deleted.",
    );
  const realRoot = rootExists
    ? resolveRealPath(root)
    : join(resolveRealPath(resolve(resolved, "..", "..")), "chrome-profiles");
  const realDir = resolveRealPath(resolved);
  if (
    realDir !== join(realRoot, name) ||
    !pathIsInside(realDir, realRoot, options.platform ?? process.platform)
  )
    throw new Error(
      `Refusing to touch profile ${name}: its folder resolves outside the managed ` +
        `profiles root (${realDir}). Nothing was stopped or deleted.`,
    );
  assertNotBrowserPath(realDir, options);
}

/**
 * Assert `userDataDir` is exactly `<dataDir>/chrome-profiles/<name>`, has no symlink in that
 * path, resolves inside the managed profiles root, and is not a real browser user-data path or
 * profile. Returns the resolved lexical folder path. Callers may call this before the folder
 * exists; creation still happens only after this check passes.
 */
export function assertSafeManagedProfileDir(
  dataDir: string,
  name: string,
  userDataDir: string,
  options: BrowserPathOptions = {},
): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name))
    throw new Error(`Refusing to touch profile ${name}: invalid profile name.`);
  const expected = join(resolve(dataDir), "chrome-profiles", name);
  const resolved = resolve(userDataDir);
  if (resolved !== expected)
    throw new Error(
      `Refusing to touch profile ${name}: its folder ${resolved} is not the Graft-managed ` +
        `folder ${expected}. Nothing was stopped or deleted.`,
    );
  assertNotBrowserPath(expected, options);
  const { root, exists } = assertManagedRoot(dataDir, name, options);
  assertProfileLeaf(resolved, name, root, exists, options);
  return resolved;
}
