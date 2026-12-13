import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { browserkitHome, readBlockedSites, saveBlockedSites } from "@browserkit/tools/host";
import { backupStateFiles, STATE_BACKUPS_DIR } from "@graft/store";

// Graft used to keep its own blocked list in its data folder; it now lives in browserkit's home,
// shared with browserkit. The old copy is merged once at startup and left in place.
//
// Sign-in no longer uses a password manager at all (Chrome's own manager fills saved logins), so
// the old password-manager.json files go: they held a Bitwarden session key.

export async function migrateGraftSettings(dataDirectory: string): Promise<void> {
  const home = browserkitHome();
  // One keep-3 backup of every file these migrations are about to change, taken before the
  // first write; a migration that changes nothing backs nothing up.
  let backedUp = false;
  const backup = (): void => {
    if (backedUp) return;
    backedUp = true;
    backupStateFiles(
      [
        join(dataDirectory, "password-manager.json"),
        join(dataDirectory, "site-rules.json"),
        join(home, "password-manager.json"),
      ],
      join(dataDirectory, STATE_BACKUPS_DIR),
      { label: "settings" },
    );
  };
  await removeOldPasswordManager(dataDirectory, home, backup);
  await migrateSiteRules(dataDirectory, home, backup);
}

async function removeOldPasswordManager(
  dataDirectory: string,
  home: string,
  backup: () => void,
): Promise<void> {
  for (const directory of [dataDirectory, home]) {
    const path = join(directory, "password-manager.json");
    if (existsSync(path)) backup();
    await rm(path, { force: true }).catch(() => undefined);
  }
}

async function migrateSiteRules(
  dataDirectory: string,
  home: string,
  backup: () => void,
): Promise<void> {
  const old = await readJson<{ blocked?: unknown }>(join(dataDirectory, "site-rules.json"));
  const blocked = Array.isArray(old?.blocked) ? old.blocked.map(String) : [];
  if (!blocked.length) return;
  const current = await readBlockedSites(home);
  const merged = [...new Set([...current, ...blocked])].sort();
  if (merged.length !== current.length) {
    backup();
    await saveBlockedSites(merged, home);
  }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}
