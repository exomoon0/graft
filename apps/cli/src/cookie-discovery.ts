import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

// Local Chrome profile discovery for the host-only cookie sync commands. This module only
// reads directory names, Local State display names and whether a cookie database exists; it
// never opens a cookie database and never reads cookie values.

export const CHROME_BROWSER_IDS = [
  "chrome",
  "chrome-beta",
  "chrome-dev",
  "chrome-canary",
  "chromium",
] as const;

export type ChromeBrowserId = (typeof CHROME_BROWSER_IDS)[number];

export interface ChromeBrowserRoot {
  id: ChromeBrowserId;
  label: string;
  userDataDir: string;
}

export interface CookieDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export interface ChromeProfileInfo {
  browser: string;
  userDataDir: string;
  directory: string;
  displayName: string;
  profileDir: string;
  cookieDb?: string;
}

export interface DiscoveredChromeBrowser {
  id: string;
  label: string;
  userDataDir: string;
  profiles: number;
  cookieDatabases: number;
}

/** Standard Chrome-family user-data roots for the platform, in a stable order. */
export function chromeUserDataRoots(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = defaultHome(env),
): ChromeBrowserRoot[] {
  const path = platform === "win32" ? win32 : posix;
  const resolvedHome = home || defaultHome(env);
  if (platform === "darwin") {
    const base = path.join(resolvedHome, "Library", "Application Support");
    const google = path.join(base, "Google");
    return darwinRoots(path, base, google);
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(resolvedHome, "AppData", "Local");
    const google = path.join(local, "Google");
    return [
      {
        id: "chrome",
        label: "Google Chrome",
        userDataDir: path.join(google, "Chrome", "User Data"),
      },
      {
        id: "chrome-beta",
        label: "Google Chrome Beta",
        userDataDir: path.join(google, "Chrome Beta", "User Data"),
      },
      {
        id: "chrome-dev",
        label: "Google Chrome Dev",
        userDataDir: path.join(google, "Chrome Dev", "User Data"),
      },
      {
        id: "chrome-canary",
        label: "Google Chrome Canary",
        userDataDir: path.join(google, "Chrome SxS", "User Data"),
      },
      {
        id: "chromium",
        label: "Chromium",
        userDataDir: path.join(local, "Chromium", "User Data"),
      },
    ];
  }
  const config = env.XDG_CONFIG_HOME || path.join(resolvedHome, ".config");
  return [
    { id: "chrome", label: "Google Chrome", userDataDir: path.join(config, "google-chrome") },
    {
      id: "chrome-beta",
      label: "Google Chrome Beta",
      userDataDir: path.join(config, "google-chrome-beta"),
    },
    {
      id: "chrome-dev",
      label: "Google Chrome Dev",
      userDataDir: path.join(config, "google-chrome-unstable"),
    },
    { id: "chromium", label: "Chromium", userDataDir: path.join(config, "chromium") },
  ];
}

function defaultHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || homedir();
}

function darwinRoots(path: typeof posix, base: string, google: string): ChromeBrowserRoot[] {
  return [
    { id: "chrome", label: "Google Chrome", userDataDir: path.join(google, "Chrome") },
    {
      id: "chrome-beta",
      label: "Google Chrome Beta",
      userDataDir: path.join(google, "Chrome Beta"),
    },
    { id: "chrome-dev", label: "Google Chrome Dev", userDataDir: path.join(google, "Chrome Dev") },
    {
      id: "chrome-canary",
      label: "Google Chrome Canary",
      userDataDir: path.join(google, "Chrome Canary"),
    },
    { id: "chromium", label: "Chromium", userDataDir: path.join(base, "Chromium") },
  ];
}

/** Resolves one browser id or throws with the supported ids. */
export function resolveChromeBrowserRoot(
  browser: string,
  options: CookieDiscoveryOptions = {},
): ChromeBrowserRoot {
  const key = browser.trim().toLowerCase();
  const roots = chromeUserDataRoots(
    options.platform,
    options.env,
    options.home || defaultHome(options.env ?? process.env),
  );
  const found = roots.find((root) => root.id === key);
  if (!found)
    throw new Error(
      `Unknown browser ${JSON.stringify(browser)}. Known local browsers: ${roots.map((root) => root.id).join(", ")}.`,
    );
  return found;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function displayNamesFromLocalState(localState: unknown): Record<string, string> {
  if (!localState || typeof localState !== "object") return {};
  const profile = (localState as { profile?: unknown }).profile;
  if (!profile || typeof profile !== "object") return {};
  const cache = (profile as { info_cache?: unknown }).info_cache;
  if (!cache || typeof cache !== "object") return {};
  const names: Record<string, string> = {};
  for (const [directory, info] of Object.entries(cache)) {
    if (!info || typeof info !== "object") continue;
    const name = (info as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) names[directory] = name.trim();
  }
  return names;
}

async function readProfileDisplayNames(userDataDir: string): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(userDataDir, "Local State"), "utf8"));
    return displayNamesFromLocalState(parsed);
  } catch {
    return {};
  }
}

function isProfileDirectory(name: string): boolean {
  return name === "Default" || /^Profile \d+$/.test(name);
}

function profileOrder(directory: string): number {
  if (directory === "Default") return 0;
  const match = /^Profile (\d+)$/.exec(directory);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

async function cookieDbFor(profileDir: string): Promise<string | undefined> {
  const modern = join(profileDir, "Network", "Cookies");
  if (await fileExists(modern)) return modern;
  const legacy = join(profileDir, "Cookies");
  if (await fileExists(legacy)) return legacy;
  return undefined;
}

/** Profiles inside a browser's user-data directory (Default, Profile N), never cookie values. */
export async function listChromeProfiles(
  browser: string,
  options: CookieDiscoveryOptions = {},
): Promise<ChromeProfileInfo[]> {
  const root = resolveChromeBrowserRoot(browser, options);
  const entries = await readdir(root.userDataDir, { withFileTypes: true }).catch(() => []);
  const names = await readProfileDisplayNames(root.userDataDir);
  const directories = entries
    .filter((entry) => entry.isDirectory() && isProfileDirectory(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => profileOrder(left) - profileOrder(right));
  const profiles: ChromeProfileInfo[] = [];
  for (const directory of directories) {
    const profileDir = join(root.userDataDir, directory);
    const cookieDb = await cookieDbFor(profileDir);
    profiles.push({
      browser: root.id,
      userDataDir: root.userDataDir,
      directory,
      displayName: names[directory] ?? directory,
      profileDir,
      ...(cookieDb ? { cookieDb } : {}),
    });
  }
  return profiles;
}

/** Local browser installations that exist and have at least one Chrome profile directory. */
export async function discoverChromeBrowsers(
  options: CookieDiscoveryOptions = {},
): Promise<DiscoveredChromeBrowser[]> {
  const roots = chromeUserDataRoots(
    options.platform,
    options.env,
    options.home || defaultHome(options.env ?? process.env),
  );
  const found: DiscoveredChromeBrowser[] = [];
  for (const root of roots) {
    if (!(await directoryExists(root.userDataDir))) continue;
    const profiles = await listChromeProfiles(root.id, options);
    if (!profiles.length) continue;
    found.push({
      id: root.id,
      label: root.label,
      userDataDir: root.userDataDir,
      profiles: profiles.length,
      cookieDatabases: profiles.filter((profile) => profile.cookieDb).length,
    });
  }
  return found;
}

/** Resolves --source-profile by directory name first, then by display name. */
export async function resolveChromeProfile(
  browser: string,
  sourceProfile: string,
  options: CookieDiscoveryOptions = {},
): Promise<ChromeProfileInfo> {
  const profiles = await listChromeProfiles(browser, options);
  const wanted = sourceProfile.trim();
  if (!wanted) throw new Error("--source-profile is required.");
  const lower = wanted.toLowerCase();
  const byDirectory = profiles.filter((profile) => profile.directory.toLowerCase() === lower);
  const matches =
    byDirectory.length > 0
      ? byDirectory
      : profiles.filter((profile) => profile.displayName.toLowerCase() === lower);
  if (matches.length === 1) {
    const profile = matches[0];
    if (!profile) throw new Error("Profile resolution failed.");
    if (!profile.cookieDb)
      throw new Error(
        `Profile ${profile.directory} (${profile.displayName}) has no Chrome cookie database.`,
      );
    return profile;
  }
  if (matches.length > 1)
    throw new Error(
      `Profile name ${JSON.stringify(sourceProfile)} is ambiguous: ${matches.map((item) => item.directory).join(", ")}. Use a profile directory name.`,
    );
  const available = profiles.map((profile) => `${profile.directory} (${profile.displayName})`);
  throw new Error(
    `Chrome profile ${JSON.stringify(sourceProfile)} was not found${available.length ? `; available: ${available.join(", ")}` : ""}.`,
  );
}
