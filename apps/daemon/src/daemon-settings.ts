// Daemon-owned runtime settings (<dataDir>/daemon-settings.json): currently the per-domain open
// pacing in milliseconds. Kept mode 0600, atomic, and independent from browser-scoped settings.
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOMAIN_PACE_DEFAULT_MS, DOMAIN_PACE_MAX_MS } from "@graft/protocol";
import { clampPace } from "./domain-pacing.js";

export interface DaemonSettingsFile {
  domainPaceMs: number;
}

export function daemonSettingsPath(dataDir: string): string {
  return join(dataDir, "daemon-settings.json");
}

function parseJsonObject(text: string, path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Invalid daemon settings in ${path}: not valid JSON.`);
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
    return parsed as Record<string, unknown>;
  throw new Error(`Invalid daemon settings in ${path}: expected an object.`);
}

function assertOnlyKeys(root: Record<string, unknown>, path: string): void {
  for (const key of Object.keys(root))
    if (!["version", "domainPaceMs"].includes(key))
      throw new Error(`Invalid daemon settings in ${path}: unknown field "${key}".`);
}

function validDomainPaceMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= DOMAIN_PACE_MAX_MS
  );
}

function parseDaemonSettings(text: string, path: string): DaemonSettingsFile {
  const root = parseJsonObject(text, path);
  assertOnlyKeys(root, path);
  if (root.version !== 1)
    throw new Error(`Invalid daemon settings in ${path}: expected version 1.`);
  const raw = root.domainPaceMs;
  if (raw === undefined) return { domainPaceMs: DOMAIN_PACE_DEFAULT_MS };
  if (!validDomainPaceMs(raw))
    throw new Error(
      `Invalid daemon settings in ${path}: domainPaceMs must be a whole number from 0 to ${DOMAIN_PACE_MAX_MS}.`,
    );
  return { domainPaceMs: raw };
}

async function readStored(dataDir: string): Promise<DaemonSettingsFile> {
  const path = daemonSettingsPath(dataDir);
  let text: string | undefined;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`Refusing ${path}: it is a symbolic link.`);
    if (!info.isFile()) throw new Error(`Refusing ${path}: it is not a regular file.`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      throw new Error(
        `Refusing ${path}: mode ${(info.mode & 0o777).toString(8)} is readable by others; it must be 600.`,
      );
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return text === undefined
    ? { domainPaceMs: DOMAIN_PACE_DEFAULT_MS }
    : parseDaemonSettings(text, path);
}

/** Reads the saved daemon settings; an absent file means defaults. */
export async function readDaemonSettingsFile(dataDir: string): Promise<DaemonSettingsFile> {
  return readStored(dataDir);
}

/** Writes the saved daemon settings atomically at mode 0600. */
export async function writeDaemonSettingsFile(
  dataDir: string,
  patch: { domainPaceMs?: number },
): Promise<DaemonSettingsFile> {
  const existing = await readStored(dataDir);
  const domainPaceMs = patch.domainPaceMs ?? existing.domainPaceMs;
  if (!Number.isInteger(domainPaceMs) || domainPaceMs < 0 || domainPaceMs > DOMAIN_PACE_MAX_MS)
    throw new Error(`domainPaceMs must be a whole number from 0 to ${DOMAIN_PACE_MAX_MS}.`);
  const path = daemonSettingsPath(dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({ version: 1, domainPaceMs: clampPace(domainPaceMs) }, null, 2) + "\n",
    { mode: 0o600 },
  );
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
  return { domainPaceMs };
}
