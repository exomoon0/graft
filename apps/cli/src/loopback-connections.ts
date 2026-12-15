import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDirectory } from "./client.js";

// The daemon's loopback side-servers (approvals inbox, patches mount) leave a small
// connection file beside core-connection.json in the data directory: url, origin, port, pid.
// These CLI commands read those files (never the network beyond loopback) to find them.

export interface LoopbackConnection {
  url: string;
  origin: string;
  port: number;
}

function isConnection(value: unknown): value is LoopbackConnection {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.url === "string" && typeof record.origin === "string";
}

/** Reads `<dataDir>/<name>-connection.json`, or undefined when the server is not running. */
export async function readConnection(name: string): Promise<LoopbackConnection | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(dataDirectory(), `${name}-connection.json`), "utf8"),
    );
    return isConnection(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The access token carried in a side-server URL's `#token=` fragment, when present. */
export function tokenFromUrl(url: string): string {
  const hash = url.split("#")[1] ?? "";
  return new URLSearchParams(hash).get("token") ?? "";
}

export const notRunning = (what: string): string =>
  `Graft's ${what} is not running (no ${what} connection file). Open Chrome with Graft loaded, then retry.`;
