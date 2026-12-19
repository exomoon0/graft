// Owner-only (0600) persistence for P2P pairing: server-side paired devices, client-side
// pairings, and the local Core proxy ports that `pair://` remote entries resolve through.
// Secrets never appear in errors or logs; symlinks and loose permissions fail closed.
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const PAIRING_DEVICES_FILE = "pairing-devices.json";
export const PAIRINGS_FILE = "pairings.json";
export const PAIR_PROXY_FILE = "pair-proxy.json";

export interface PairedDeviceRecord {
  deviceId: string;
  name?: string;
  clientNodeId: string;
  credential: string;
  clientHostName?: string;
  createdAt: string;
  lastSeenAt?: string;
  lastMode?: "direct" | "relay";
}

export interface PairingRecord {
  id: string;
  remoteHostName: string;
  serverNodeId: string;
  credential: string;
  direct: string[];
  relay?: string;
  mode?: "direct" | "relay";
  createdAt: string;
  lastConnectedAt?: string;
}

export interface PairProxyRecord {
  id: string;
  port: number;
  createdAt: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPrivateJson(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error(`Refusing ${path}: it must be a regular file.`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      throw new Error(`Refusing ${path}: it must be mode 600.`);
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid JSON in ${path}.`);
  }
}

async function writePrivateJson(path: string, body: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

function stringField(row: Record<string, unknown>, key: string): string | undefined {
  return typeof row[key] === "string" && row[key] ? (row[key] as string) : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item))
    : [];
}

function parseDeviceRecord(row: unknown): PairedDeviceRecord | undefined {
  if (!isObject(row)) return undefined;
  const deviceId = stringField(row, "deviceId");
  const clientNodeId = stringField(row, "clientNodeId");
  const credential = stringField(row, "credential");
  if (!deviceId || !clientNodeId || !credential) return undefined;
  const name = stringField(row, "name");
  const clientHostName = stringField(row, "clientHostName");
  const lastSeenAt = stringField(row, "lastSeenAt");
  const lastMode = row.lastMode === "direct" || row.lastMode === "relay" ? row.lastMode : undefined;
  return {
    deviceId,
    ...(name ? { name } : {}),
    clientNodeId,
    credential,
    ...(clientHostName ? { clientHostName } : {}),
    createdAt: stringField(row, "createdAt") ?? new Date(0).toISOString(),
    ...(lastSeenAt ? { lastSeenAt } : {}),
    ...(lastMode ? { lastMode } : {}),
  };
}

export async function readPairedDevices(directory: string): Promise<PairedDeviceRecord[]> {
  const parsed = await readPrivateJson(join(directory, PAIRING_DEVICES_FILE));
  if (parsed === undefined) return [];
  if (!isObject(parsed) || !Array.isArray(parsed.devices)) return [];
  return parsed.devices
    .map(parseDeviceRecord)
    .filter((item): item is PairedDeviceRecord => item !== undefined);
}

export async function writePairedDevices(
  directory: string,
  devices: readonly PairedDeviceRecord[],
): Promise<void> {
  await writePrivateJson(join(directory, PAIRING_DEVICES_FILE), { version: 1, devices });
}

function parsePairingRecord(row: unknown): PairingRecord | undefined {
  if (!isObject(row)) return undefined;
  const id = stringField(row, "id");
  const remoteHostName = stringField(row, "remoteHostName");
  const serverNodeId = stringField(row, "serverNodeId");
  const credential = stringField(row, "credential");
  if (!id || !remoteHostName || !serverNodeId || !credential) return undefined;
  const relay = stringField(row, "relay");
  const mode = row.mode === "direct" || row.mode === "relay" ? row.mode : undefined;
  const lastConnectedAt = stringField(row, "lastConnectedAt");
  return {
    id,
    remoteHostName,
    serverNodeId,
    credential,
    direct: stringList(row.direct),
    ...(relay ? { relay } : {}),
    ...(mode ? { mode } : {}),
    createdAt: stringField(row, "createdAt") ?? new Date(0).toISOString(),
    ...(lastConnectedAt ? { lastConnectedAt } : {}),
  };
}

export async function readPairings(directory: string): Promise<PairingRecord[]> {
  const parsed = await readPrivateJson(join(directory, PAIRINGS_FILE));
  if (parsed === undefined) return [];
  if (!isObject(parsed) || !Array.isArray(parsed.pairings)) return [];
  return parsed.pairings
    .map(parsePairingRecord)
    .filter((item): item is PairingRecord => item !== undefined);
}

export async function writePairings(
  directory: string,
  pairings: readonly PairingRecord[],
): Promise<void> {
  await writePrivateJson(join(directory, PAIRINGS_FILE), { version: 1, pairings });
}

function parseProxyRecord(row: unknown): PairProxyRecord | undefined {
  if (!isObject(row)) return undefined;
  const id = stringField(row, "id");
  const port =
    typeof row.port === "number" && Number.isSafeInteger(row.port) ? row.port : undefined;
  if (!id || port === undefined || port <= 0 || port > 65_535) return undefined;
  return { id, port, createdAt: stringField(row, "createdAt") ?? new Date(0).toISOString() };
}

export async function readPairProxies(directory: string): Promise<PairProxyRecord[]> {
  const parsed = await readPrivateJson(join(directory, PAIR_PROXY_FILE));
  if (parsed === undefined) return [];
  if (!isObject(parsed) || !Array.isArray(parsed.pairings)) return [];
  return parsed.pairings
    .map(parseProxyRecord)
    .filter((item): item is PairProxyRecord => item !== undefined);
}

export async function writePairProxies(
  directory: string,
  proxies: readonly PairProxyRecord[],
): Promise<void> {
  await writePrivateJson(join(directory, PAIR_PROXY_FILE), { version: 1, pairings: proxies });
}
