// The daemon's loopback CDP fallback for managed Chrome profiles. A profile launched by
// `graft browsers launch` runs with --remote-debugging-port and records its port and extension
// instance id in profiles.json; when another extension's chrome-extension:// frame blocks
// chrome.debugger.attach on a login page, the engine asks this handler to relay page commands
// over that profile's own 127.0.0.1 DevTools endpoint. A stock everyday Chrome has no entry here,
// so the probe answers unavailable and the engine hands the step to the user instead.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLoopbackCdpHandler, type LoopbackCdpHandler } from "@browserkit/cdp";

interface ProfileEntry {
  name?: unknown;
  port?: unknown;
  clientInstanceId?: unknown;
}

/**
 * The managed profile's loopback debugging port for one connected browser instance, from the
 * CLI's profiles.json (matched by extension instance id, else by the browser name in
 * browser-names.json). Undefined when no managed profile is bound to this browser.
 */
export async function managedLoopbackPort(
  dataRoot: string,
  clientInstanceId: string,
): Promise<number | undefined> {
  let parsed: { profiles?: Record<string, ProfileEntry> };
  try {
    parsed = JSON.parse(await readFile(join(dataRoot, "profiles.json"), "utf8")) as {
      profiles?: Record<string, ProfileEntry>;
    };
  } catch {
    return undefined;
  }
  const profiles = parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {};
  const entries = Object.values(profiles);
  let match = entries.find((entry) => entry.clientInstanceId === clientInstanceId);
  if (!match) {
    try {
      const names = JSON.parse(
        await readFile(join(dataRoot, "browser-names.json"), "utf8"),
      ) as Record<string, unknown>;
      const name = names[clientInstanceId];
      if (typeof name === "string")
        match = profiles[name] ?? entries.find((entry) => entry.name === name);
    } catch {
      // No name binding: only a direct instance-id match counts.
    }
  }
  const port = Number(match?.port);
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
}

/** The daemon handler bound to one connected browser instance. */
export function createManagedLoopbackHandler(
  dataRoot: string,
  clientInstanceId: string,
): LoopbackCdpHandler {
  return createLoopbackCdpHandler({
    resolvePort: () => managedLoopbackPort(dataRoot, clientInstanceId),
  });
}

/** The daemon's loopback handler for a browser, or undefined when the profile is unmanaged. */
export function managedLoopbackFor(
  dataRoot: string | undefined,
  clientInstanceId: string,
): LoopbackCdpHandler | undefined {
  return dataRoot ? createManagedLoopbackHandler(dataRoot, clientInstanceId) : undefined;
}
