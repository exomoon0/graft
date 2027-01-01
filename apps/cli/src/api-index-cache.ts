import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ActiveSiteRecord, CachedManifestMeta, IndexManifest } from "./api-index-types.js";
import { assertSafeRelativePath } from "./api-index-validate.js";

// Atomic file-backed cache for verified API Index manifests and site pairs.
// All updates stage into temp files in the same directory and rename into place,
// so a corrupt or failing update never clobbers the last good cached version.

async function writeAtomic(targetPath: string, bytes: Uint8Array | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, bytes);
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJsonIfExists<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function safeJoin(root: string, relPath: string): string {
  assertSafeRelativePath(relPath, "cache");
  const full = resolve(root, relPath);
  const rootPrefix = `${resolve(root)}/`;
  if (!full.startsWith(rootPrefix)) throw new Error(`Cache path escaped root: ${relPath}`);
  return full;
}

export class ApiIndexCache {
  readonly root: string;

  constructor(cacheDir: string) {
    this.root = resolve(cacheDir);
  }

  private manifestPath(): string {
    return join(this.root, "manifest.json");
  }

  private metaPath(): string {
    return join(this.root, "meta.json");
  }

  private pinsPath(): string {
    return join(this.root, "pins.json");
  }

  private activePath(siteId: string): string {
    return safeJoin(this.root, `sites/${siteId}/active.json`);
  }

  async readManifest(): Promise<IndexManifest | undefined> {
    return readJsonIfExists<IndexManifest>(this.manifestPath());
  }

  async writeManifest(manifest: IndexManifest): Promise<void> {
    await writeAtomic(this.manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  async readMeta(): Promise<CachedManifestMeta | undefined> {
    return readJsonIfExists<CachedManifestMeta>(this.metaPath());
  }

  async writeMeta(meta: CachedManifestMeta): Promise<void> {
    await writeAtomic(this.metaPath(), `${JSON.stringify(meta, null, 2)}\n`);
  }

  async readPins(): Promise<Record<string, string>> {
    return (await readJsonIfExists<Record<string, string>>(this.pinsPath())) ?? {};
  }

  async setPin(siteId: string, version: string): Promise<void> {
    const pins = await this.readPins();
    pins[siteId] = version;
    await writeAtomic(this.pinsPath(), `${JSON.stringify(pins, null, 2)}\n`);
  }

  async removePin(siteId: string): Promise<boolean> {
    const pins = await this.readPins();
    if (!(siteId in pins)) return false;
    delete pins[siteId];
    await writeAtomic(this.pinsPath(), `${JSON.stringify(pins, null, 2)}\n`);
    return true;
  }

  async readActive(siteId: string): Promise<ActiveSiteRecord | undefined> {
    return readJsonIfExists<ActiveSiteRecord>(this.activePath(siteId));
  }

  async readPairBytes(
    siteId: string,
    version: string,
  ): Promise<
    { apiBytes: Buffer; skillBytes: Buffer; apiPath: string; skillPath: string } | undefined
  > {
    const apiPath = safeJoin(this.root, `sites/${siteId}/${version}/api.json`);
    const skillPath = safeJoin(this.root, `sites/${siteId}/${version}/SKILL.md`);
    try {
      const [apiBytes, skillBytes] = await Promise.all([readFile(apiPath), readFile(skillPath)]);
      return { apiBytes, skillBytes, apiPath, skillPath };
    } catch {
      return undefined;
    }
  }

  /** Atomically commits a verified pair and swaps active.json; callers verify before calling. */
  async commitPair(
    record: ActiveSiteRecord,
    apiBytes: Uint8Array,
    skillBytes: Uint8Array,
  ): Promise<{ apiPath: string; skillPath: string }> {
    const apiPath = safeJoin(this.root, `sites/${record.siteId}/${record.version}/api.json`);
    const skillPath = safeJoin(this.root, `sites/${record.siteId}/${record.version}/SKILL.md`);
    await writeAtomic(apiPath, apiBytes);
    await writeAtomic(skillPath, skillBytes);
    await writeAtomic(this.activePath(record.siteId), `${JSON.stringify(record, null, 2)}\n`);
    return { apiPath, skillPath };
  }
}
