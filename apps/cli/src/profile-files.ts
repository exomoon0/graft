import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Small managed-profile side files: browser-name bindings and extension-folder discovery.

const NAMES_FILE = "browser-names.json";

/**
 * Names a just-launched profile in the same browser-names.json the daemon reads for
 * --browser <name>, so a launched profile is usable by name without a second command.
 */
export async function bindBrowserName(
  dataDir: string,
  clientInstanceId: string,
  name: string,
): Promise<void> {
  const path = join(dataDir, NAMES_FILE);
  let names: Record<string, string>;
  try {
    names = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
  } catch {
    names = {};
  }
  for (const [id, value] of Object.entries(names))
    if (value === name && id !== clientInstanceId) delete names[id];
  names[clientInstanceId] = name;
  await mkdir(dataDir, { recursive: true });
  await writeFile(path + ".tmp", JSON.stringify(names, null, 2));
  await rename(path + ".tmp", path);
}

/** The built extension folder to load, when this checkout has one. */
export async function defaultExtensionDir(): Promise<string | undefined> {
  const configured = process.env.GRAFT_EXTENSION_DIR;
  if (configured) return configured;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const folder = join(root, "apps", "chrome-extension", "native-dist");
  try {
    await access(join(folder, "manifest.json"), constants.R_OK);
    return folder;
  } catch {
    return undefined;
  }
}
