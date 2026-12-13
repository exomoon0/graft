import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Pre-migration backups: before any state migration writes, the files it is about to change are
// copied into `<state dir>/backups/pre-migration-<stamp>-<label>/` (0600 files), and only the
// newest three backups are kept. A backup failure propagates: migrating without a way back is
// worse than refusing to start.

export const STATE_BACKUP_KEEP = 3;
export const STATE_BACKUPS_DIR = "backups";

export interface StateBackupOptions {
  keep?: number;
  now?: Date;
  label?: string;
}

/** Copies one state file before a migration touches it; undefined when the file is absent. */
export function backupStateFile(
  filePath: string,
  options: StateBackupOptions = {},
): string | undefined {
  return backupStateFiles([filePath], backupsDirFor(filePath), options);
}

/**
 * Copies every existing file into one timestamped backup directory under `backupsDir`, prunes
 * to the newest `keep` backups, and returns the backup directory (undefined when no file
 * existed, in which case nothing is created).
 */
export function backupStateFiles(
  files: readonly string[],
  backupsDir: string,
  options: StateBackupOptions = {},
): string | undefined {
  const existing = files.filter((file) => existsSync(file));
  if (!existing.length) return undefined;
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const label = (options.label ?? "state").replace(/[^a-zA-Z0-9._-]+/g, "-");
  const target = join(backupsDir, `pre-migration-${stamp}-${label}`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const file of existing) {
    const destination = join(target, basename(file));
    copyFileSync(file, destination);
    chmodSync(destination, 0o600);
  }
  pruneStateBackups(backupsDir, options.keep ?? STATE_BACKUP_KEEP);
  return target;
}

/** Removes all but the newest `keep` pre-migration backups in `backupsDir`. */
export function pruneStateBackups(backupsDir: string, keep: number): void {
  let entries: string[];
  try {
    entries = readdirSync(backupsDir);
  } catch {
    return;
  }
  const backups = entries
    .filter((name) => name.startsWith("pre-migration-"))
    .sort()
    .reverse();
  for (const name of backups.slice(Math.max(0, keep)))
    rmSync(join(backupsDir, name), { recursive: true, force: true });
}

function backupsDirFor(filePath: string): string {
  return join(dirname(filePath), STATE_BACKUPS_DIR);
}
