import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

// Lifecycle safety for managed Chrome profiles: a profile operation may only ever touch the
// one folder Graft created for it, and only one lifecycle operation per profile may run at
// a time (in this process and across processes). Everything here fails closed: a path that
// is not strictly the managed folder for the name, or a lock that cannot be taken, is an
// error and nothing is signalled or deleted.

export interface ProfileLockDeps {
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  lockTimeoutMs?: number;
}

/** The managed profiles root: `<dataDir>/chrome-profiles`. */
export function managedProfilesRoot(dataDir: string): string {
  return resolve(dataDir, "chrome-profiles");
}

/** The one folder a managed profile name may use: `<root>/<name>`. */
export function managedProfileDir(dataDir: string, name: string): string {
  return join(managedProfilesRoot(dataDir), name);
}

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

/**
 * Asserts `userDataDir` is exactly the managed folder for `name`: lexically equal to
 * `<dataDir>/chrome-profiles/<name>` (so traversal, another profile's folder and any
 * user-owned path are refused) and, when the folders exist, its real path is the real
 * managed folder (so a symlink escape is refused too). Returns the lexical path.
 */
export async function assertManagedProfileDir(
  dataDir: string,
  name: string,
  userDataDir: string,
): Promise<string> {
  const expected = managedProfileDir(dataDir, name);
  const resolved = resolve(userDataDir);
  if (resolved !== expected)
    throw new Error(
      `Refusing to touch profile ${name}: its folder ${resolved} is not the Graft-managed ` +
        `folder ${expected}. Nothing was stopped or deleted.`,
    );
  const info = await lstat(resolved).catch(() => undefined);
  if (info?.isSymbolicLink())
    throw new Error(
      `Refusing to touch profile ${name}: its folder is a symlink (${resolved}). ` +
        "Nothing was stopped or deleted.",
    );
  if (info) {
    await mkdir(managedProfilesRoot(dataDir), { recursive: true });
    const [realRoot, realDir] = await Promise.all([
      realpath(managedProfilesRoot(dataDir)),
      realpath(resolved),
    ]);
    if (realDir !== join(realRoot, name) || !isInside(realRoot, realDir))
      throw new Error(
        `Refusing to touch profile ${name}: its folder resolves outside the managed ` +
          `profiles root (${realDir}). Nothing was stopped or deleted.`,
      );
  }
  return resolved;
}

/** Whether an entry is Graft-managed (not user-owned): its folder is the managed one. */
export function isManagedProfilePath(dataDir: string, name: string, userDataDir: string): boolean {
  return resolve(userDataDir) === managedProfileDir(dataDir, name);
}

/**
 * Serializes lifecycle operations per profile: an in-process promise chain (concurrent
 * callers in this process queue instead of racing) plus a cross-process lock file
 * (`<name>.lock` beside the profile folder, created exclusively). A lock held by a live
 * other process past the timeout is a busy error, never a steal; a lock whose holder pid
 * is dead is reclaimed.
 */
export class ProfileLocks {
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ProfileLockDeps) {}

  async withLock<T>(dataDir: string, name: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(name) ?? Promise.resolve();
    let releaseChain!: () => void;
    const mine = new Promise<void>((done) => {
      releaseChain = done;
    });
    const queued = previous.catch(() => undefined).then(() => mine);
    this.chains.set(name, queued);
    await previous.catch(() => undefined);
    try {
      const release = await this.acquireFileLock(dataDir, name);
      try {
        return await run();
      } finally {
        await release();
      }
    } finally {
      releaseChain();
      if (this.chains.get(name) === queued) this.chains.delete(name);
    }
  }

  private async acquireFileLock(dataDir: string, name: string): Promise<() => Promise<void>> {
    const root = managedProfilesRoot(dataDir);
    await mkdir(root, { recursive: true });
    const lockPath = join(root, `${name}.lock`);
    const token = randomUUID();
    const timeoutMs = this.deps.lockTimeoutMs ?? 10_000;
    const deadline = this.deps.now() + timeoutMs;
    for (;;) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.writeFile(`${process.pid}:${token}\n`);
        await handle.close();
        return async () => {
          const held = await readFile(lockPath, "utf8").catch(() => "");
          if (held.startsWith(`${process.pid}:${token}`))
            await rm(lockPath, { force: true }).catch(() => undefined);
        };
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
        if (await this.reclaimIfStale(lockPath)) continue;
        if (this.deps.now() >= deadline)
          throw new Error(
            `Profile ${name} is busy: another graft process holds its lifecycle lock ` +
              `(${lockPath}). Retry when it finishes; nothing was changed.`,
            { cause: error },
          );
        await this.deps.sleep(50);
      }
    }
  }

  private async reclaimIfStale(lockPath: string): Promise<boolean> {
    const text = await readFile(lockPath, "utf8").catch(() => undefined);
    if (text === undefined) return true;
    const pid = Number(text.split(":", 1)[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || this.deps.isAlive(pid)) return false;
    await rm(lockPath, { force: true }).catch(() => undefined);
    return true;
  }
}
