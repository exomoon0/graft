import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Persistent Chrome profiles loaded with --load-extension can keep a stale compiled
// service-worker.js in Default/Service Worker/ScriptCache when native-dist is rebuilt in place.
// When the extension's build-info.json stamp changes, remove only ScriptCache before launching
// Chrome (leaves cookies, logins, storage, and IndexedDB untouched).

export const EXTENSION_BUILD_MARKER_FILE = "graft-extension-build.txt";

function buildStampFromText(text: string | undefined): string | undefined {
  if (!text?.trim()) return undefined;
  try {
    const parsed = JSON.parse(text) as { build?: unknown } | null;
    if (typeof parsed?.build === "string" && parsed.build.trim()) return parsed.build.trim();
  } catch {
    // Plain text fallback below.
  }
  return text.trim();
}

export async function readExtensionBuildStamp(extensionDir: string): Promise<string | undefined> {
  try {
    return buildStampFromText(await readFile(join(extensionDir, "build-info.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export interface ServiceWorkerCacheResult {
  cleared: boolean;
  previousBuild?: string;
  currentBuild?: string;
}

/**
 * Clears `<userDataDir>/Default/Service Worker/ScriptCache` when the loaded extension's
 * build-info.json stamp differs from the stamp last launched in that profile folder.
 * Best-effort and strictly scoped to the single ScriptCache subdirectory.
 */
export async function clearStaleServiceWorkerCache(
  userDataDir: string,
  extensionDir: string,
): Promise<ServiceWorkerCacheResult> {
  const currentBuild = await readExtensionBuildStamp(extensionDir);
  if (!currentBuild) return { cleared: false };
  const markerPath = join(userDataDir, EXTENSION_BUILD_MARKER_FILE);
  const previousBuild = (await readFile(markerPath, "utf8").catch(() => "")).trim() || undefined;
  if (previousBuild === currentBuild) return { cleared: false, previousBuild, currentBuild };
  const scriptCacheDir = join(userDataDir, "Default", "Service Worker", "ScriptCache");
  await rm(scriptCacheDir, { recursive: true, force: true }).catch(() => undefined);
  await writeFile(markerPath, `${currentBuild}\n`, "utf8").catch(() => undefined);
  return {
    cleared: true,
    ...(previousBuild ? { previousBuild } : {}),
    currentBuild,
  };
}
