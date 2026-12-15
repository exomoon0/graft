import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { posix, win32 } from "node:path";

// Chrome binary discovery for managed profiles: platform install locations, PATH names,
// and the Playwright cache on Linux. Moved verbatim from profile-manager.ts; that module
// re-exports these names so existing imports keep working.

/** Injectable seams for Chrome discovery (tests fake the filesystem per platform). */
export interface ChromeLookupDeps {
  exists?: (path: string) => Promise<boolean>;
  listDir?: (path: string) => Promise<string[]>;
  homeDir?: string;
}

const joinFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32.join : posix.join);

/**
 * Absolute Chrome install locations for a platform, best first. Pure (no filesystem):
 * macOS app bundles under /Applications and ~/Applications; Windows Program Files and
 * LocalAppData. Linux resolves through PATH and the Playwright cache in findChromeBinary.
 */
export function chromeCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string[] {
  const join = joinFor(platform);
  if (platform === "darwin") {
    const home = homeDir ?? env.HOME ?? "";
    const apps = ["/Applications", ...(home ? [join(home, "Applications")] : [])];
    const bundles = [
      ["Google Chrome.app", "Contents", "MacOS", "Google Chrome"],
      ["Chromium.app", "Contents", "MacOS", "Chromium"],
      ["Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
      ["Chromium for Testing.app", "Contents", "MacOS", "Chromium"],
    ];
    return apps.flatMap((root) => bundles.map((parts) => join(root, ...parts)));
  }
  if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData =
      env.LOCALAPPDATA ?? join(homeDir ?? env.USERPROFILE ?? "C:\\Users\\user", "AppData", "Local");
    const roots = [programFiles, programFilesX86, localAppData];
    return [
      ...roots.map((root) => join(root, "Google", "Chrome", "Application", "chrome.exe")),
      ...roots.map((root) => join(root, "Chromium", "Application", "chrome.exe")),
    ];
  }
  return [];
}

/** Executable names looked up on PATH, per platform. */
export function chromePathNames(platform: NodeJS.Platform): string[] {
  if (platform === "win32") return ["chrome.exe", "google-chrome", "chromium"];
  if (platform === "linux")
    return [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "google-chrome-for-testing",
    ];
  return [];
}

/** The Playwright Chromium cache binary on Linux, newest layout first, when present. */
async function playwrightChrome(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  deps: Required<Pick<ChromeLookupDeps, "exists" | "listDir">>,
): Promise<string | undefined> {
  const cacheBase = env.XDG_CACHE_HOME?.trim() || posix.join(homeDir, ".cache");
  const root = posix.join(cacheBase, "ms-playwright");
  const builds = ((await deps.listDir(root).catch(() => [])) as string[])
    .filter((name) => /^chromium-/.test(name))
    .sort()
    .reverse();
  for (const build of builds) {
    const buildDir = posix.join(root, build);
    const layouts = ((await deps.listDir(buildDir).catch(() => [])) as string[])
      .filter((name) => /^chrome-linux/.test(name))
      .sort()
      .reverse();
    for (const layout of layouts) {
      const candidate = posix.join(buildDir, layout, "chrome");
      if (await deps.exists(candidate)) return candidate;
    }
  }
  return undefined;
}

async function defaultListDir(path: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return readdir(path);
}

async function defaultChromeExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first PATH name that resolves on this platform (PATH splits on ";" on win32). */
async function chromeOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  const join = joinFor(platform);
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of String(env.PATH ?? "")
    .split(separator)
    .filter(Boolean)) {
    const cleanDir = dir.replace(/^"|"$/g, "");
    for (const name of chromePathNames(platform)) {
      const full = join(cleanDir, name);
      if (await exists(full)) return full;
    }
  }
  return undefined;
}

/** The first existing absolute install location for this platform, when one is present. */
async function chromeInInstallLocations(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of chromeCandidates(platform, env, homeDir || undefined)) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The Chrome binary: GRAFT_CHROME_BIN/CHROME_PATH first, then the platform's install
 * locations, then PATH names (split on the platform's own separator), then — on Linux —
 * the Playwright Chromium cache.
 */
export async function findChromeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: ChromeLookupDeps = {},
): Promise<string | undefined> {
  const named = env.GRAFT_CHROME_BIN || env.CHROME_PATH;
  if (named) return named;
  const exists = deps.exists ?? defaultChromeExists;
  const homeDir = deps.homeDir ?? env.HOME ?? "";
  const installed = await chromeInInstallLocations(env, platform, homeDir, exists);
  if (installed) return installed;
  const onPath = await chromeOnPath(env, platform, exists);
  if (onPath) return onPath;
  return chromeInPlaywrightCache(env, platform, homeDir, exists, deps.listDir ?? defaultListDir);
}

/** The Playwright-cache Chromium on Linux (the last resort), undefined elsewhere. */
async function chromeInPlaywrightCache(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: (path: string) => Promise<boolean>,
  listDir: (path: string) => Promise<string[]>,
): Promise<string | undefined> {
  if (platform !== "linux" || !homeDir) return undefined;
  return playwrightChrome(env, homeDir, { exists, listDir });
}
