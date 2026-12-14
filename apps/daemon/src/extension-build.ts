import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// The build-info.json written next to the built extension. Every heartbeat acknowledgement
// carries it; an extension built from different revisions reloads itself. Reading on each ack
// also catches a newer build that lands while Chrome stays open.

const installed = fileURLToPath(
  new URL("../../chrome-extension/native-dist/build-info.json", import.meta.url),
);

export async function installedExtensionBuild(): Promise<string | undefined> {
  try {
    return (await readFile(process.env.GRAFT_EXTENSION_BUILD_INFO ?? installed, "utf8")).trim();
  } catch {
    return undefined;
  }
}

// What each connected extension last reported by heartbeat, keyed by its socket (weakly, so a
// disconnect forgets it). An undefined value is noted explicitly: the extension predates the
// build field, so the daemon answers its heartbeats in kind and never asks it to reload.
const reportedBySocket = new WeakMap<object, string | undefined>();

export function noteReportedExtensionBuild(socket: object, build: string | undefined): void {
  reportedBySocket.set(socket, build);
}

/** Its reported build string, null when it reports none, or undefined when it has not reported yet. */
export function reportedExtensionBuild(socket: object): string | null | undefined {
  return reportedBySocket.has(socket) ? (reportedBySocket.get(socket) ?? null) : undefined;
}
