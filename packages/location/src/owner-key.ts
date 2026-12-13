import { randomBytes } from "node:crypto";
import { chmod, lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, UntrustedDirError } from "./private-dir.js";

// The daemon's owner credential: loopback alone is not authentication on a multi-user host, so
// the data directory holds an `owner-key` file only its owner can read (0700 dir, 0600 file).
// Startup creates it once, tightens a loose file it owns, and refuses a symlinked or foreign
// one outright. Windows has no mode bits and its ACLs are out of scope here: the key is a no-op.

export const OWNER_KEY_FILE = "owner-key";
const KEY_PATTERN = /^[0-9a-f]{64}$/;

export interface OwnerKeyOptions {
  uid?: number;
  fix?: string;
}

export function ownerKeyPath(directory: string): string {
  return join(directory, OWNER_KEY_FILE);
}

/** What an inspection of the owner key found; `ok` means present, owned, and mode 0600. */
export interface OwnerKeyStatus {
  present: boolean;
  ok: boolean;
  mode?: number;
  problem?: string;
}

export async function ownerKeyStatus(
  directory: string,
  options: OwnerKeyOptions = {},
): Promise<OwnerKeyStatus> {
  if (!unix()) return { present: false, ok: true };
  const path = ownerKeyPath(directory);
  let stats;
  try {
    stats = await lstat(path);
  } catch {
    return { present: false, ok: false, problem: "no owner key" };
  }
  const mode = stats.mode & 0o777;
  if (stats.isSymbolicLink() || !stats.isFile())
    return { present: true, ok: false, mode, problem: "the owner key is not a regular file" };
  const uid = options.uid ?? process.getuid?.();
  if (uid !== undefined && stats.uid !== uid)
    return {
      present: true,
      ok: false,
      mode,
      problem: `the owner key is owned by uid ${stats.uid}`,
    };
  if ((mode & 0o077) !== 0)
    return { present: true, ok: false, mode, problem: "the owner key is readable by others" };
  return { present: true, ok: true, mode };
}

/**
 * Loads the owner key, creating it at mode 0600 on first run. An existing key this user owns is
 * tightened back to 0600 when looser; a symlinked, non-file, or foreign key is refused and left
 * unchanged, as is its content. Returns the hex key, or undefined where modes do not apply.
 */
export async function ensureOwnerKey(
  directory: string,
  options: OwnerKeyOptions = {},
): Promise<string | undefined> {
  if (!unix()) return undefined;
  const fix = options.fix ?? "Set GRAFT_DATA_DIR to a directory you own with mode 700.";
  await ensurePrivateDir(directory, { fix });
  const path = ownerKeyPath(directory);
  const uid = options.uid ?? process.getuid?.() ?? 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await readOwnedKey(path, directory, fix, uid);
    if (existing) return existing;
    const key = randomBytes(32).toString("hex");
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.write(`${key}\n`);
      } finally {
        await handle.close();
      }
      await chmod(path, 0o600).catch(() => undefined);
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  return readOwnedKey(path, directory, fix, uid);
}

async function readOwnedKey(
  path: string,
  directory: string,
  fix: string,
  uid: number,
): Promise<string | undefined> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.uid !== uid)
    throw new UntrustedDirError(
      directory,
      "the owner key is not a regular file owned by this user",
      fix,
    );
  if ((stats.mode & 0o777 & 0o077) !== 0) await chmod(path, 0o600);
  const key = (await readFile(path, "utf8")).trim();
  if (!KEY_PATTERN.test(key))
    throw new UntrustedDirError(directory, "the owner key is malformed", fix);
  return key;
}

function unix(): boolean {
  return process.platform !== "win32" && typeof process.getuid === "function";
}
